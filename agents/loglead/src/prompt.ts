/**
 * The agent's prompt for an OpenRCA task: the system prompt, the tools, and the
 * first user message, with how the agent reads the answer. With a skill
 * library, the system prompt describes it, the first message shows it, and a
 * writable library adds the message that starts the reflection and how the
 * agent reads the feedback. The sections that do not depend on the benchmark
 * are exported for the RCAEval prompt in `rcaeval.ts`.
 *
 * The domain knowledge in the system prompt is RCA-Agent's, from
 * `background.json`, which `scripts/extract-background.ts` writes from
 * OpenRCA's prompts. The rest of the system prompt describes the container,
 * the tools, and how the answer is scored. It names no component, KPI, or
 * failure beyond what RCA-Agent's prompts name.
 *
 * The system prompt and the tools depend only on the scenario, its candidates,
 * and the limits, so every request of a task, and every task of a scenario,
 * starts with the same bytes, which prompt caching needs. The issue goes in the
 * first user message, and so does the skill library, which changes from task
 * to task.
 *
 * The tools are bash, `submit_answer`, and the tools of the LogLead MCP
 * server, each under its own name after {@link logLeadPrefix}. The system
 * prompt tells the model to analyse logs with the LogLead tools and not with
 * bash, so a trajectory shows whether the model followed that instruction.
 *
 * @module
 */
import { createHash } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { readSubmission, submitAnswerTool } from "./answer.ts";
import type { McpTool } from "./mcp.ts";
import { isRecord, type Candidates, type OpenRcaTask } from "./task.ts";

/**
 * RCA-Agent's domain knowledge for one scenario. `schema` describes the
 * telemetry and holds a `{cand}` placeholder where RCA-Agent's prompt lists
 * the candidates. `cand` is that list as RCA-Agent writes it, and `candidates`
 * holds its entries.
 */
export type ScenarioBackground = {
  readonly schema: string;
  readonly cand: string;
  readonly candidates: Candidates;
};

/** RCA-Agent's domain knowledge: its rules, and the background of each scenario. */
export type Background = {
  readonly source: string;
  readonly rules: string;
  readonly scenarios: Readonly<Record<string, ScenarioBackground>>;
};

/**
 * The limits that the agent works within, which the system prompt states.
 * `maxSteps` bounds the tool calls of the investigation, and
 * `maxReflectionSteps`, set only with a skill library, those of the reflection
 * after the answer.
 */
export type Limits = {
  readonly maxSteps: number;
  readonly maxReflectionSteps?: number;
  readonly commandTimeoutSeconds: number;
  readonly outputChars: number;
};

/**
 * The skill library as the prompt shows it: `dir` is its path in the
 * container, and `description` is the text of `describeLibrary`. A `frozen`
 * library is read-only, and the task has no reflection.
 */
export type LibraryView = {
  readonly dir: string;
  readonly description: string;
  readonly frozen: boolean;
};

/**
 * How a task with a writable library reflects after its answer. `message`
 * starts the reflection, and quotes the runner's feedback on the task, if it
 * shows any. `readFeedback` reads that feedback, the JSON in
 * `/feedback/feedback.json`, as the text that `message` quotes, or undefined
 * if it holds none.
 */
export type ReflectionPrompt = {
  readonly message: (feedback: string | undefined) => string;
  readonly readFeedback: (value: unknown) => string | undefined;
};

/**
 * The input of a `submit_answer` call, read: the `prediction` that
 * `/out/prediction.json` holds, or the `problems` that reject it, with the
 * prediction of its valid part, if it has one.
 */
export type Submission =
  | { readonly valid: true; readonly prediction: string }
  | {
      readonly valid: false;
      readonly problems: readonly string[];
      readonly partial: string | undefined;
    };

/**
 * The parts of a request that stay the same for a whole task, and how the
 * agent reads the input of a `submit_answer` call. `reflection` is set only
 * with a writable library.
 */
export type Prompt = {
  readonly system: string;
  readonly tools: readonly Anthropic.Messages.ToolUnion[];
  readonly instruction: string;
  readonly readAnswer: (input: unknown) => Submission;
  readonly reflection?: ReflectionPrompt;
  readonly sha256: string;
};

/** The name of the bash tool. */
export const bash = "bash";

/** What starts the name of every LogLead tool, as the model sees it. */
export const logLeadPrefix = "loglead_";

/** The LogLead MCP server's guide to its tools, and the tools. */
export type LogLead = {
  readonly instructions: string;
  readonly tools: readonly McpTool[];
};

/** The path of the script that writes a day's logs as a LogLead log root. */
export const logRootScript = "/agent/log_root.py";

const placeholder = "{cand}";

/**
 * Builds the prompt for the OpenRCA `task`. With candidates equal to
 * RCA-Agent's, the system prompt lists them as RCA-Agent's prompt does. With
 * other candidates, it lists those, and without candidates it lists none.
 * `logLead` is what the LogLead MCP server says about itself. Without a
 * `library`, the prompt is that of the `loglead` baseline. With one, the system
 * prompt describes it after the LogLead section, the first message ends with
 * its description, and the feedback of a writable library is OpenRCA's scoring
 * points.
 *
 * @throws Error if `background` has no scenario named like the task's.
 */
export function buildPrompt(
  task: OpenRcaTask,
  background: Background,
  limits: Limits,
  logLead: LogLead,
  library?: LibraryView,
): Prompt {
  const scenario = background.scenarios[task.scenario];
  if (scenario === undefined) throw new Error(`No background for scenario ${task.scenario}`);
  const cand = candidatesSection(task.candidates, scenario);
  const domain =
    cand === undefined
      ? scenario.schema.replace(`\n\n${placeholder}\n\n`, "\n\n")
      : scenario.schema.replace(placeholder, cand);
  const system = [
    intro,
    environmentSection(limits, csvTelemetry),
    logAnalysisSection(logLead.instructions, csvLogs),
    ...(library === undefined ? [] : [librarySection(library, limits)]),
    "There is some domain knowledge for you:",
    domain,
    background.rules,
    answer(task.candidates !== undefined),
  ].join("\n\n");
  const tools = [bashTool, submitAnswerTool(task.candidates), ...logLeadTools(logLead)];
  const reflection = reflectionOf(library, limits, {
    message: reflectionMessage,
    readFeedback: scoringPointsOf,
    placeholder: "{scoring points}",
  });
  return {
    system,
    tools,
    instruction: firstMessage(task.instruction, library),
    readAnswer: (input) => readSubmission(input, task),
    ...(reflection?.reflection === undefined ? {} : { reflection: reflection.reflection }),
    sha256: promptSha256(system, tools, reflection?.messages),
  };
}

/**
 * How one benchmark words the reflection: `message` starts it in the library
 * `dir` with `steps` tool calls, `readFeedback` reads the runner's feedback,
 * and `placeholder` stands for the feedback in the prompt's SHA-256.
 */
export type ReflectionWording = {
  readonly message: (dir: string, steps: number, feedback: string | undefined) => string;
  readonly readFeedback: (value: unknown) => string | undefined;
  readonly placeholder: string;
};

/**
 * The reflection of a task with `library`, and the reflection messages that
 * the prompt's SHA-256 covers: none for a frozen library, and undefined
 * without a library.
 */
export function reflectionOf(
  library: LibraryView | undefined,
  limits: Limits,
  wording: ReflectionWording,
): { readonly reflection?: ReflectionPrompt; readonly messages: readonly string[] } | undefined {
  if (library === undefined) return undefined;
  const steps = limits.maxReflectionSteps ?? 0;
  if (library.frozen || steps === 0) return { messages: [] };
  const message = (feedback: string | undefined) => wording.message(library.dir, steps, feedback);
  return {
    reflection: { message, readFeedback: wording.readFeedback },
    messages: [message(undefined), message(wording.placeholder)],
  };
}

/** The bash tool, which runs commands in the container's shell. */
export const bashTool = { type: "bash_20250124", name: bash } as const;

/** The tools of the LogLead MCP server, each under its name after {@link logLeadPrefix}. */
export function logLeadTools(logLead: LogLead): Anthropic.Messages.Tool[] {
  return logLead.tools.map((tool) => ({
    name: `${logLeadPrefix}${tool.name}`,
    description: tool.description,
    input_schema: { ...tool.inputSchema, type: "object" },
  }));
}

/** The first user message, which holds the issue, and the library's description, if there is a library. */
export function firstMessage(instruction: string, library?: LibraryView): string {
  const shown = library === undefined ? "" : `${library.description}\n\n`;
  return `The issue you are going to solve is:\n\n${instruction}\n\n${shown}Solve the issue step-by-step.`;
}

/**
 * The SHA-256 of what is the same for every task of a scenario: the system
 * prompt and the tools, and, with a library, the reflection messages with a
 * placeholder for the feedback.
 */
export function promptSha256(
  system: string,
  tools: readonly Anthropic.Messages.ToolUnion[],
  reflections?: readonly string[],
): string {
  const covered = reflections === undefined ? { system, tools } : { system, tools, reflections };
  return createHash("sha256").update(JSON.stringify(covered)).digest("hex");
}

function scoringPointsOf(feedback: unknown): string | undefined {
  const points = isRecord(feedback) ? feedback.scoringPoints : undefined;
  return typeof points === "string" && points.trim() !== "" ? points : undefined;
}

function candidatesSection(
  candidates: Candidates | undefined,
  scenario: ScenarioBackground,
): string | undefined {
  if (candidates === undefined) return undefined;
  if (sameCandidates(candidates, scenario.candidates)) return scenario.cand;
  const list = (names: readonly string[]) => names.map((name) => `- ${name}`).join("\n");
  return `## POSSIBLE ROOT CAUSE COMPONENTS:\n\n${list(candidates.components)}\n\n## POSSIBLE ROOT CAUSE REASONS:\n\n${list(candidates.reasons)}`;
}

function sameCandidates(a: Candidates, b: Candidates): boolean {
  const same = (x: readonly string[], y: readonly string[]) =>
    x.length === y.length && x.every((name, i) => name === y[i]);
  return same(a.components, b.components) && same(a.reasons, b.reasons);
}

const intro =
  "You are a DevOps assistant for failure diagnosis. To solve the given issue, you analyze the telemetry files of the target system by running commands with the bash tool and by analysing its logs with the LogLead tools, and you approximate the answer step-by-step from the results. When you have found the root causes, you report them with the submit_answer tool.";

const csvTelemetry =
  'Some telemetry files are larger than 1 GB, more than fits in your memory. Query large CSV files with DuckDB, which streams them from disk, and load only the rows or aggregates that you need into pandas. For example: `python3 -c "import duckdb; duckdb.sql(\\"SELECT cmdb_id, count(*) FROM read_csv(\'/data/<date>/metric/<file>.csv\') GROUP BY cmdb_id\\").show()"`. DuckDB sets its memory limit and its threads from the container\'s limits, and it spills to `.tmp/` in the working directory, so run it from `/tmp/`.';

const csvLogs = [
  "- LogLead compares folders of log files, and finds the folder, the file, and the lines that differ from the others. The telemetry keeps a day's logs in CSV files under `/data/<date>/log/`, which LogLead does not read, so write the period you need as a log root first:",
  `  \`cd /tmp && python3 ${logRootScript} --day /data/<date> --from HH:MM --to HH:MM --slice-minutes 30 --out /tmp/logs\``,
  "  It writes one folder per slice, named by the slice's start and end in UTC+8, such as `1430-1500`, with one file per component and log name and one log message per line. Include the time of the failure and a few hours before it, so LogLead can compare the slice of the failure with normal slices. `--files` takes the names of single log files of the day if the period is too large.",
  "- Pass the LogLead tools paths under `/tmp/`. LogLead keeps its own files under `/tmp/` too, and all of them count toward your memory.",
  "- A day without a `log` folder has no logs. Then LogLead does not apply, and you work from the metrics and the traces.",
];

/**
 * The environment section of the system prompt: the container, the shell, and
 * the limits. `telemetry` is the item that says how to read the benchmark's
 * telemetry files.
 */
export function environmentSection(limits: Limits, telemetry: string): string {
  return `## YOUR ENVIRONMENT

- The bash tool runs commands in a Linux container without network access. The bash session keeps its working directory, variables, and files between calls. Each \`python3\` call is a new process, so Python variables do not persist: save results that you want to reuse to files in \`/tmp/\`.
- The telemetry directory is \`/data/\`, which is read-only. \`/tmp/\` is writable, and the bash session starts there. Files in \`/tmp/\` count toward your memory limit.
- Python 3 is installed with pandas, pytz, DuckDB, and LogLead.
- ${telemetry}
- A command that runs longer than ${limits.commandTimeoutSeconds} seconds is stopped, and the bash session restarts: its working directory and variables are lost, but files remain.
- Output longer than ${limits.outputChars} characters is cut in the middle, so print only what you need.
- You can make at most ${limits.maxSteps} tool calls. After the last one, you can only submit your answer.`;
}

/**
 * The section of the system prompt that tells the model to analyse the logs
 * with LogLead. `logs` are the items that say where the benchmark keeps its
 * logs and how to write them as a log root. `instructions` is the LogLead MCP
 * server's own guide to its tools.
 */
export function logAnalysisSection(instructions: string, logs: readonly string[]): string {
  const guide =
    instructions.trim() === ""
      ? []
      : ["", "LogLead's own guide to its tools:", "", instructions.trim()];
  return [
    "## LOG ANALYSIS WITH LOGLEAD",
    "",
    `- Analyse the system's logs with the LogLead tools, whose names start with \`${logLeadPrefix}\`. Do not search or read the log files with bash, for example with grep, awk, pandas, or DuckDB. Use bash for the metric and trace files, and to prepare the logs for LogLead.`,
    ...logs,
    "- Each LogLead call counts as one tool call.",
    ...guide,
  ].join("\n");
}

/** The section of the system prompt that describes the skill library and how to use it. */
export function librarySection({ dir, frozen }: LibraryView, limits: Limits): string {
  const use = [
    `- Before you write analysis code, check whether a skill already does the job. If one does, run it, for example \`python3 ${dir}/<name>.py <arguments>\`, and do not write the same code again.`,
    "- A skill can be wrong or incomplete. Check its output as you would check your own code, and do not let a skill's output stand in for evidence that you have not looked at.",
  ];
  const lines = frozen
    ? [
        `- \`${dir}/\` is a read-only directory. It holds the scripts that you wrote and checked on earlier issues of this system, your skills, and \`${dir}/README.md\` lists them. The first message shows the library.`,
        ...use,
        lessonsUse(dir),
      ]
    : [
        `- \`${dir}/\` is a writable directory that persists between the issues of this system. It holds the scripts that you wrote on earlier issues, your skills, and \`${dir}/README.md\` lists them. The first message shows the library as it is now.`,
        ...use,
        lessonsUse(dir),
        `- After you submit your answer, you get up to ${limits.maxReflectionSteps ?? 0} more tool calls to add skills and to fix the ones that failed you.`,
      ];
  return `## YOUR SKILL LIBRARY\n\n${lines.join("\n")}`;
}

function lessonsUse(dir: string): string {
  return `- \`${dir}/LESSONS.md\` holds what earlier issues taught you about diagnosing this system. The first message shows it. Apply a lesson that fits, and check it against this issue's telemetry before you rely on it.`;
}

/** The reflection's rule for the library's index, `README.md` in `dir`. */
export function readmeRule(dir: string): string {
  return `- Keep \`${dir}/README.md\` current and under 6,000 characters, with one short entry per skill: its file, what it does, and how to call it. The first message of the next issue shows only its first 8,000 characters.`;
}

function reflectionMessage(dir: string, steps: number, scoringPoints: string | undefined): string {
  const rules = [
    "- Save each repeated step as a script that takes its inputs as arguments, such as the date, the time window, and the component. Never fix this issue's values in the code.",
    "- A skill holds a method, not a finding. Do not record this issue's answer, its time window, or what you concluded about a component.",
    "- Improve a skill that exists before you add one that overlaps it.",
    readmeRule(dir),
  ];
  const end = `You can make at most ${steps} more tool calls. When you are done, end your turn without calling a tool.`;
  if (scoringPoints === undefined) {
    return [
      "Your answer is recorded and cannot change. You will not learn whether it was correct.",
      `Now improve your skill library in \`${dir}/\` for the next issues of this system. Look back at this investigation: which steps would you repeat on another issue, and which skills failed or misled you?`,
      [
        ...rules,
        "- Fix or delete a skill that gave wrong output.",
        "- Run each skill that you add or change once, to see that it works.",
        "- If this investigation taught you nothing that is worth a skill, change nothing.",
      ].join("\n"),
      end,
    ].join("\n\n");
  }
  return [
    "Your answer is recorded and cannot change. This issue is scored on these points:",
    scoringPoints.trim(),
    `First compare your answer with the points, and say which parts were right and which were wrong. Then improve your skill library in \`${dir}/\` for the next issues of this system.`,
    [
      "- If a part of your answer was wrong, find the step or the skill that led you there. Fix that skill, or delete it if you cannot make it point to the true root cause on this issue's data. Do not leave a skill as it is after it misled you.",
      "- Add or change a skill only if, run on this issue's data, its output points to the true root cause. Run it, and compare its output with the points before you keep it. Delete what fails that check.",
      "- If your answer was right, save the steps that produced the deciding evidence, under the same check.",
      ...rules,
      `- Keep \`${dir}/LESSONS.md\`, a list of at most 20 short lessons about diagnosing this system. Add a lesson when the points show that your reasoning went wrong, or right, in a way that will recur: how a kind of failure shows in the telemetry, how to tell two kinds apart, or which signal marks the time a root cause began. Write each lesson as a rule that holds for other days. Merge a lesson into one that it overlaps, and correct one that this issue contradicts.`,
      "- A lesson never names this issue's date or time window, and never says which component or reason was the answer here.",
      "- Never write the scoring points, or anything that only they told you about this one issue, into the library.",
      "- If you cannot verify a change against the points, change nothing.",
    ].join("\n"),
    end,
  ].join("\n\n");
}

function answer(withCandidates: boolean): string {
  const select = withCandidates
    ? [
        "- Select each root cause component and reason from the possible root cause components and reasons above.",
      ]
    : [];
  return [
    "## YOUR ANSWER",
    "",
    "Call submit_answer once, when you have found the root causes. It ends your investigation.",
    "",
    "- Give one root cause per failure, as many as the issue says occurred.",
    "- Give only the fields that the issue asks for, and set the others to null.",
    "- Give the root cause occurrence datetime in UTC+8, in the format `YYYY-MM-DD HH:MM:SS`.",
    ...select,
    "- Do not be too conservative in selecting the root cause components and reasons. Be decisive to infer a possible answer based on your current observation.",
    "",
    "The answer is scored field by field. A datetime is correct within one minute of the true root cause occurrence time, and a component or a reason is correct only if it is exactly the true one. If the number of root causes differs from the number of failures, every field scores zero. The order of the root causes does not matter.",
  ].join("\n");
}
