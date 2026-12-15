/**
 * The `skills` agent: the `react` baseline with a skill library that it
 * improves itself. Claude investigates in a ReAct loop with a bash tool over
 * the telemetry and a tool to submit the answer. It answers OpenRCA and
 * RCAEval tasks. The scripts in `/skills` persist from one task of a scenario
 * to the next. While it is learning, the model reflects after each answer: it
 * sees the runner's feedback on the task, if the runner shows it, OpenRCA's
 * scoring points or RCAEval's root cause, and adds or fixes scripts that it has
 * checked against it. With a frozen library, it uses the scripts and changes
 * nothing.
 *
 * The image runs this file. It reads the task from `/task.json`, its settings
 * from the environment, and its library from `/skills`. It investigates the
 * telemetry in `/data`, and writes three files to `/out`: `prediction.json`,
 * the answer in the prediction JSON of the task's benchmark, if it has one,
 * written before the reflection starts; `trajectory.jsonl`, one line per event
 * as it happens; and `summary.json`, how the task ended, what it cost, and how
 * it used and changed the library. The process exits with 0 whenever the loop ends, with
 * or without an answer, and with 1 only if the agent itself fails.
 *
 * The environment:
 * - `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY`, which the SDK reads.
 * - `EVORCA_MODEL`, `claude-sonnet-5` by default, and `EVORCA_EFFORT`, `high`
 *   by default.
 * - `EVORCA_TASK_BUDGET_USD`, if set: the loop wraps up at 80% of it, and the
 *   reflection ends at 95% of it.
 * - `EVORCA_TASK_TIMEOUT_SECONDS`, if set: the loop wraps up at 80% of it, and
 *   the reflection ends at 90% of it.
 * - `EVORCA_SEED`, which the summary records. The model takes no seed.
 * - `EVORCA_SKILLS_MODE`, `learning` by default, or `frozen`: the library is
 *   read-only, and the task ends at the answer.
 *
 * @module
 */
import { appendFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import background from "../background.json" with { type: "json" };
import { BashSession } from "./bash.ts";
import { efforts, investigate, type Effort, type Event, type Outcome } from "./loop.ts";
import { bash, buildPrompt, type Background, type Limits, type Prompt } from "./prompt.ts";
import { buildRcaEvalPrompt } from "./rcaeval.ts";
import {
  describeLibrary,
  libraryChange,
  readLibrary,
  type LibraryChange,
  type SkillFile,
} from "./skills.ts";
import { parseTask, type Task } from "./task.ts";
import { prices, type Prices } from "./usage.ts";

/** The agent's settings from the environment. */
export type Config = {
  readonly model: string;
  readonly prices: Prices;
  readonly effort: Effort;
  readonly skillsMode: SkillsMode;
  readonly budgetUsd?: number;
  readonly timeoutSeconds?: number;
  readonly seed?: string;
};

const skillsModes = ["learning", "frozen"] as const;

/** Whether the tasks of the run may change the library. */
export type SkillsMode = (typeof skillsModes)[number];

/**
 * How a task used and changed the library. `sawScoringPoints` says whether the
 * reflection quoted the runner's feedback on the task: OpenRCA's scoring
 * points, or RCAEval's root cause. `usedInInvestigation` counts the commands of
 * the investigation that name the library's folder. `before` and `after` list
 * the library's files at the start of the task and at its end.
 */
export type SkillsSummary = LibraryChange & {
  readonly mode: SkillsMode;
  readonly sawScoringPoints: boolean;
  readonly usedInInvestigation: number;
  readonly before: readonly SkillFile[];
  readonly after: readonly SkillFile[];
};

/** What `summary.json` holds. */
export type Summary = Omit<Outcome, "prediction" | "costUsd"> & {
  readonly skills: SkillsSummary;
  readonly model: string;
  readonly effort: Effort;
  readonly promptSha256: string;
  readonly seed: string | null;
  readonly estimatedCostUsd: number;
  readonly budgetUsd: number | null;
  readonly softBudgetUsd: number | null;
  readonly maxSteps: number;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly seconds: number;
};

/**
 * The agent's limits. RCA-Agent runs at most 25 controller steps, each of
 * which may execute code twice, and stops a cell after 60 seconds on two CPUs.
 */
export const limits: Limits = {
  maxSteps: 50,
  maxReflectionSteps: 10,
  commandTimeoutSeconds: 120,
  outputChars: 16_000,
};

const maxTokens = [16_000, 32_000] as const;
const wrapUpShare = 0.8;
const reflectionBudgetShare = 0.95;
const reflectionTimeShare = 0.9;

/**
 * Reads the agent's settings from `env`.
 *
 * @throws Error if the model has no prices, the effort or the skills mode is
 *   unknown, or the budget or the timeout is not a positive number.
 */
export function readConfig(env: NodeJS.ProcessEnv): Config {
  const model = env.EVORCA_MODEL ?? "claude-sonnet-5";
  const modelPrices = prices[model];
  if (modelPrices === undefined) throw new Error(`No prices for EVORCA_MODEL ${model}`);
  const effortName = env.EVORCA_EFFORT ?? "high";
  const effort = efforts.find((level) => level === effortName);
  if (effort === undefined) throw new Error(`Unknown EVORCA_EFFORT ${effortName}`);
  const modeName = env.EVORCA_SKILLS_MODE ?? "learning";
  const skillsMode = skillsModes.find((mode) => mode === modeName);
  if (skillsMode === undefined) throw new Error(`Unknown EVORCA_SKILLS_MODE ${modeName}`);
  const budgetUsd = positive(env, "EVORCA_TASK_BUDGET_USD");
  const timeoutSeconds = positive(env, "EVORCA_TASK_TIMEOUT_SECONDS");
  return {
    model,
    prices: modelPrices,
    effort,
    skillsMode,
    ...(budgetUsd === undefined ? {} : { budgetUsd }),
    ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
    ...(env.EVORCA_SEED === undefined ? {} : { seed: env.EVORCA_SEED }),
  };
}

function positive(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const text = env[name];
  if (text === undefined || text === "") return undefined;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0)
    throw new Error(`${name} is not a positive number: ${text}`);
  return value;
}

/**
 * What {@link runTask} needs. The shell runs in `shellCwd` with `shellEnv`,
 * and the library is the folder `skillsDir`. While learning, the agent waits
 * up to `feedbackWaitMs` after the answer for the runner to write its feedback
 * on the task to `feedbackPath`.
 */
export type TaskRun = {
  readonly task: Task;
  readonly config: Config;
  readonly client: Anthropic;
  readonly outDir: string;
  readonly shellCwd: string;
  readonly skillsDir: string;
  readonly feedbackPath?: string;
  readonly feedbackWaitMs?: number;
  readonly shellEnv: NodeJS.ProcessEnv;
  readonly limits?: Limits;
  readonly now?: () => number;
};

/**
 * Runs the agent on one task, writes its files to `outDir`, and returns the
 * summary.
 *
 * @throws Error if the agent fails, as distinct from the model or the API.
 */
export async function runTask(run: TaskRun): Promise<Summary> {
  const { task, config, client, outDir } = run;
  const now = run.now ?? Date.now;
  const frozen = config.skillsMode === "frozen";
  const taskLimits = { ...(run.limits ?? limits), ...(frozen ? { maxReflectionSteps: 0 } : {}) };
  const startedAt = now();
  const { skillsDir } = run;
  const before = await readLibrary(skillsDir);
  const library = { dir: skillsDir, description: describeLibrary(before, skillsDir), frozen };
  const prompt =
    task.benchmark === "rcaeval"
      ? buildRcaEvalPrompt(task, taskLimits, library)
      : buildPrompt(task, typedBackground, taskLimits, library);
  const share = (value: number | undefined, part: number) =>
    value === undefined ? undefined : value * part;
  const softBudgetUsd = share(config.budgetUsd, wrapUpShare);
  const reflectionBudgetUsd = share(config.budgetUsd, reflectionBudgetShare);
  const timeoutMs = share(config.timeoutSeconds, 1000);
  const deadline = timeoutMs === undefined ? undefined : startedAt + timeoutMs * wrapUpShare;
  const reflectionDeadline =
    timeoutMs === undefined ? undefined : startedAt + timeoutMs * reflectionTimeShare;
  const trajectory = join(outDir, "trajectory.jsonl");
  let usedInInvestigation = 0;
  const log = (event: Event | TaskEvent) => {
    if (event.type === "tool" && event.phase === "investigation" && event.name === bash) {
      if (JSON.stringify(event.input).includes(skillsDir)) usedInInvestigation += 1;
    }
    appendFileSync(
      trajectory,
      `${JSON.stringify({ at: new Date(now()).toISOString(), ...event })}\n`,
    );
  };
  log({
    type: "task",
    task,
    model: config.model,
    effort: config.effort,
    limits: taskLimits,
    promptSha256: prompt.sha256,
    system: prompt.system,
    tools: prompt.tools,
    skills: before.files,
  });
  const writePrediction = (prediction: string) =>
    writeFile(join(outDir, "prediction.json"), prediction);
  let sawScoringPoints = false;
  const onAnswer = async (prediction: string) => {
    await writePrediction(prediction);
    if (run.feedbackPath === undefined) return undefined;
    const feedback = await readFeedback(run.feedbackPath, run.feedbackWaitMs ?? 20_000);
    const quoted = feedback === undefined ? undefined : prompt.readFeedback(feedback);
    sawScoringPoints = quoted !== undefined;
    return quoted;
  };
  const shell = new BashSession({
    cwd: run.shellCwd,
    env: run.shellEnv,
    timeoutMs: taskLimits.commandTimeoutSeconds * 1000,
    outputChars: taskLimits.outputChars,
  });
  let outcome: Outcome;
  try {
    outcome = await investigate({
      client,
      prompt,
      shell,
      limits: taskLimits,
      log,
      now,
      onAnswer,
      settings: {
        model: config.model,
        effort: config.effort,
        prices: config.prices,
        maxTokens,
        ...(softBudgetUsd === undefined ? {} : { softBudgetUsd }),
        ...(deadline === undefined ? {} : { deadline }),
        ...(reflectionBudgetUsd === undefined ? {} : { reflectionBudgetUsd }),
        ...(reflectionDeadline === undefined ? {} : { reflectionDeadline }),
      },
    });
  } finally {
    shell.restart();
  }
  if (outcome.prediction !== undefined) await writePrediction(outcome.prediction);
  const after = await readLibrary(skillsDir);
  const endedAt = now();
  const { prediction: _, costUsd, ...rest } = outcome;
  const summary: Summary = {
    ...rest,
    skills: {
      mode: config.skillsMode,
      sawScoringPoints,
      usedInInvestigation,
      ...libraryChange(before, after),
      before: before.files,
      after: after.files,
    },
    model: config.model,
    effort: config.effort,
    promptSha256: prompt.sha256,
    seed: config.seed ?? null,
    estimatedCostUsd: costUsd,
    budgetUsd: config.budgetUsd ?? null,
    softBudgetUsd: softBudgetUsd ?? null,
    maxSteps: taskLimits.maxSteps,
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date(endedAt).toISOString(),
    seconds: (endedAt - startedAt) / 1000,
  };
  await writeFile(join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}

const typedBackground: Background = background;

/**
 * Waits up to `waitMs` for the runner to write `path`, and returns the JSON
 * value in it, or undefined if the file does not come.
 */
async function readFeedback(path: string, waitMs: number): Promise<unknown> {
  const until = Date.now() + waitMs;
  for (;;) {
    const text = await readFile(path, "utf8").catch(() => undefined);
    if (text !== undefined) return JSON.parse(text);
    if (Date.now() >= until) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

type TaskEvent = {
  readonly type: "task";
  readonly task: Task;
  readonly model: string;
  readonly effort: Effort;
  readonly limits: Limits;
  readonly promptSha256: string;
  readonly system: string;
  readonly tools: Prompt["tools"];
  readonly skills: readonly SkillFile[];
};

/**
 * The environment of the bash session: the agent's own, without the API key,
 * the proxy's address, and the agent's settings.
 */
export function shellEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !/^(ANTHROPIC|EVORCA)_/.test(name)),
  );
}

if (import.meta.main) {
  try {
    const config = readConfig(process.env);
    const task = parseTask(await readFile("/task.json", "utf8"));
    const summary = await runTask({
      task,
      config,
      client: new Anthropic({ maxRetries: 5 }),
      outDir: "/out",
      shellCwd: "/tmp",
      skillsDir: "/skills",
      ...(config.skillsMode === "learning" ? { feedbackPath: "/feedback/feedback.json" } : {}),
      shellEnv: shellEnvironment(process.env),
    });
    const { added, changed, removed } = summary.skills;
    console.log(
      `${summary.stopCause}, ${summary.answer} answer, ${summary.steps} steps, $${summary.estimatedCostUsd.toFixed(4)}, skills +${added.length} ~${changed.length} -${removed.length}`,
    );
    process.exit(0);
  } catch (error) {
    console.error(error);
    await writeFile(
      "/out/summary.json",
      `${JSON.stringify({ stopCause: "crashed", error: String(error) }, null, 2)}\n`,
    ).catch(() => {});
    process.exit(1);
  }
}
