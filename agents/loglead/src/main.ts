/**
 * The `loglead` agent: the `react` baseline with the tools of the LogLead MCP
 * server. Claude investigates in a ReAct loop with a bash tool over the
 * telemetry, the LogLead tools for the logs, and a tool to submit the answer,
 * with no memory between tasks and no self-improvement. It answers OpenRCA and
 * RCAEval tasks.
 *
 * With `EVORCA_SKILLS_MODE` set, it is the self-improving LogLead agent, which
 * `evorca evaluate --agent=loglead-skills` runs: the `skills` agent's library
 * in `/skills` and its reflection, on top of this agent's prompt and tools.
 * With an empty library in a `frozen` run, its prompt is that of this agent
 * with the library's section and description added.
 *
 * The image runs this file. It reads the task from `/task.json` and its
 * settings from the environment, investigates the telemetry in `/data`, and
 * writes three files to `/out`: `prediction.json`, the answer in the
 * prediction JSON of the task's benchmark, if it has one; `trajectory.jsonl`,
 * one line per event as it happens; and `summary.json`, how the task ended and
 * what it cost, and, with a library, how the task used and changed it. The
 * process exits with 0 whenever the loop ends, with or without an answer, and
 * with 1 only if the agent itself fails.
 *
 * The environment:
 * - `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY`, which the SDK reads.
 * - `EVORCA_MODEL`, `claude-sonnet-5` by default, and `EVORCA_EFFORT`, `high`
 *   by default.
 * - `EVORCA_TASK_BUDGET_USD`, if set: the loop wraps up at 80% of it.
 * - `EVORCA_TASK_TIMEOUT_SECONDS`, if set: the loop wraps up at 80% of it.
 * - `EVORCA_SEED`, which the summary records. The model takes no seed.
 * - `EVORCA_SKILLS_MODE`, if set, `learning` or `frozen`: the task reads the
 *   library in `/skills`. While learning, it reflects after the answer, until
 *   95% of the budget or 90% of the timeout. A frozen library is read-only, and
 *   the task ends at the answer.
 *
 * @module
 */
import { appendFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import background from "../background.json" with { type: "json" };
import { BashSession } from "./bash.ts";
import {
  efforts,
  investigate,
  type Effort,
  type Event,
  type Outcome,
  type Reflection,
} from "./loop.ts";
import { startMcpServer, type ToolServer } from "./mcp.ts";
import {
  bash,
  buildPrompt,
  type Background,
  type LibraryView,
  type Limits,
  type Prompt,
} from "./prompt.ts";
import { buildRcaEvalPrompt } from "./rcaeval.ts";
import {
  describeLibrary,
  libraryChange,
  readLibrary,
  readSources,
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
  readonly budgetUsd?: number;
  readonly timeoutSeconds?: number;
  readonly seed?: string;
  readonly skillsMode?: SkillsMode;
};

const skillsModes = ["learning", "frozen"] as const;

/** Whether the tasks of the run may change the library. */
export type SkillsMode = (typeof skillsModes)[number];

/**
 * How a task used and changed the library, as the `skills` agent reports it.
 * `sawScoringPoints` says whether the reflection quoted the runner's feedback
 * on the task. `usedInInvestigation` counts the commands of the investigation
 * that name the library's folder. `before` and `after` list the library's
 * files at the start of the task and at its end.
 */
export type SkillsSummary = LibraryChange & {
  readonly mode: SkillsMode;
  readonly sawScoringPoints: boolean;
  readonly usedInInvestigation: number;
  readonly before: readonly SkillFile[];
  readonly after: readonly SkillFile[];
};

/**
 * What `summary.json` holds. `stepsByTool` counts the tool calls of the
 * investigation that ran by the tool's name, so it shows how much of the
 * investigation used LogLead. Only a task with a library has `reflection` and
 * `skills`.
 */
export type Summary = Omit<Outcome, "prediction" | "costUsd" | "reflection"> & {
  readonly reflection?: Reflection | null;
  readonly skills?: SkillsSummary;
  readonly stepsByTool: Readonly<Record<string, number>>;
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
export const limits: Limits = { maxSteps: 50, commandTimeoutSeconds: 120, outputChars: 16_000 };

/** The tool calls of the reflection after the answer, as the `skills` agent allows. */
export const maxReflectionSteps = 10;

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
  const budgetUsd = positive(env, "EVORCA_TASK_BUDGET_USD");
  const timeoutSeconds = positive(env, "EVORCA_TASK_TIMEOUT_SECONDS");
  const modeName = env.EVORCA_SKILLS_MODE;
  const skillsMode = skillsModes.find((mode) => mode === modeName);
  if (modeName !== undefined && skillsMode === undefined) {
    throw new Error(`Unknown EVORCA_SKILLS_MODE ${modeName}`);
  }
  return {
    model,
    prices: modelPrices,
    effort,
    ...(budgetUsd === undefined ? {} : { budgetUsd }),
    ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
    ...(env.EVORCA_SEED === undefined ? {} : { seed: env.EVORCA_SEED }),
    ...(skillsMode === undefined ? {} : { skillsMode }),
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
 * and `startLogLead` starts the LogLead MCP server. With a skills mode in the
 * config, the library is the folder `skillsDir`, and while learning the agent
 * waits up to `feedbackWaitMs` after the answer for the runner to write its
 * feedback on the task to `feedbackPath`.
 */
export type TaskRun = {
  readonly task: Task;
  readonly config: Config;
  readonly client: Anthropic;
  readonly outDir: string;
  readonly shellCwd: string;
  readonly shellEnv: NodeJS.ProcessEnv;
  readonly startLogLead: (timeoutMs: number) => Promise<ToolServer>;
  readonly skillsDir?: string;
  readonly feedbackPath?: string;
  readonly feedbackWaitMs?: number;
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
  const mode = config.skillsMode;
  const baseLimits = run.limits ?? limits;
  const taskLimits: Limits =
    mode === undefined
      ? baseLimits
      : {
          ...baseLimits,
          maxReflectionSteps:
            mode === "frozen" ? 0 : (baseLimits.maxReflectionSteps ?? maxReflectionSteps),
        };
  const startedAt = now();
  const skillsDir = run.skillsDir ?? "/skills";
  const before = mode === undefined ? undefined : await readLibrary(skillsDir);
  const library: LibraryView | undefined =
    before === undefined
      ? undefined
      : {
          dir: skillsDir,
          description: describeLibrary(before, skillsDir),
          frozen: mode === "frozen",
        };
  const logLead = await run.startLogLead(taskLimits.commandTimeoutSeconds * 1000);
  const prompt =
    task.benchmark === "rcaeval"
      ? buildRcaEvalPrompt(task, taskLimits, logLead, library)
      : buildPrompt(task, typedBackground, taskLimits, logLead, library);
  const share = (value: number | undefined, part: number) =>
    value === undefined ? undefined : value * part;
  const softBudgetUsd = share(config.budgetUsd, wrapUpShare);
  const timeoutMs = share(config.timeoutSeconds, 1000);
  const deadline = timeoutMs === undefined ? undefined : startedAt + timeoutMs * wrapUpShare;
  const reflecting = prompt.reflection !== undefined;
  const reflectionBudgetUsd = reflecting
    ? share(config.budgetUsd, reflectionBudgetShare)
    : undefined;
  const reflectionDeadline =
    reflecting && timeoutMs !== undefined ? startedAt + timeoutMs * reflectionTimeShare : undefined;
  const trajectory = join(outDir, "trajectory.jsonl");
  const stepsByTool: Record<string, number> = {};
  let usedInInvestigation = 0;
  const recorded = new Set<string>();
  const log = (event: Event | TaskEvent) => {
    const investigating = event.type === "tool" && event.phase !== "reflection";
    if (event.type === "tool" && event.step !== null && investigating) {
      stepsByTool[event.name] = (stepsByTool[event.name] ?? 0) + 1;
    }
    const namesLibrary =
      library !== undefined &&
      event.type === "tool" &&
      event.name === bash &&
      JSON.stringify(event.input).includes(skillsDir);
    if (namesLibrary && investigating) usedInInvestigation += 1;
    const sources = namesLibrary ? { skills: readSources(skillsDir, recorded) } : {};
    appendFileSync(
      trajectory,
      `${JSON.stringify({ at: new Date(now()).toISOString(), ...event, ...sources })}\n`,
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
    ...(before === undefined ? {} : { skills: before.files }),
  });
  const shell = new BashSession({
    cwd: run.shellCwd,
    env: run.shellEnv,
    timeoutMs: taskLimits.commandTimeoutSeconds * 1000,
    outputChars: taskLimits.outputChars,
  });
  const writePrediction = (prediction: string) =>
    writeFile(join(outDir, "prediction.json"), prediction);
  let sawScoringPoints = false;
  const onAnswer = async (prediction: string) => {
    await writePrediction(prediction);
    if (run.feedbackPath === undefined || prompt.reflection === undefined) return undefined;
    const feedback = await readFeedback(run.feedbackPath, run.feedbackWaitMs ?? 20_000);
    const quoted = feedback === undefined ? undefined : prompt.reflection.readFeedback(feedback);
    sawScoringPoints = quoted !== undefined;
    return quoted;
  };
  let outcome: Outcome;
  try {
    outcome = await investigate({
      client,
      prompt,
      shell,
      logLead,
      limits: taskLimits,
      log,
      onAnswer,
      now,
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
    logLead.close();
  }
  if (outcome.prediction !== undefined) await writePrediction(outcome.prediction);
  const endedAt = now();
  const { prediction: _, costUsd, reflection, ...rest } = outcome;
  const after = mode === undefined ? undefined : await readLibrary(skillsDir);
  const skills =
    mode === undefined || before === undefined || after === undefined
      ? {}
      : {
          reflection: reflection ?? null,
          skills: {
            mode,
            sawScoringPoints,
            usedInInvestigation,
            ...libraryChange(before, after),
            before: before.files,
            after: after.files,
          },
        };
  const summary: Summary = {
    ...rest,
    ...skills,
    stepsByTool,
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
  readonly skills?: readonly SkillFile[];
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
      shellEnv: shellEnvironment(process.env),
      ...(config.skillsMode === "learning" ? { feedbackPath: "/feedback/feedback.json" } : {}),
      startLogLead: (timeoutMs) =>
        startMcpServer({
          command: "loglead-mcp",
          args: [],
          cwd: "/tmp",
          env: shellEnvironment(process.env),
          timeoutMs,
        }),
    });
    const changes =
      summary.skills === undefined
        ? ""
        : `, skills +${summary.skills.added.length} ~${summary.skills.changed.length} -${summary.skills.removed.length}`;
    console.log(
      `${summary.stopCause}, ${summary.answer} answer, ${summary.steps} steps, $${summary.estimatedCostUsd.toFixed(4)}${changes}`,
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
