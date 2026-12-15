/**
 * The agent's prompt for an OpenRCA task: the system prompt, the tools, and the
 * first user message, with how the agent reads the answer. The sections that do
 * not depend on the benchmark are exported for the RCAEval prompt in
 * `rcaeval.ts`.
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
 * first user message.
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
import type { Candidates, OpenRcaTask } from "./task.ts";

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

/** The limits that the agent works within, which the system prompt states. */
export type Limits = {
  readonly maxSteps: number;
  readonly commandTimeoutSeconds: number;
  readonly outputChars: number;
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
 * agent reads the input of a `submit_answer` call.
 */
export type Prompt = {
  readonly system: string;
  readonly tools: readonly Anthropic.Messages.ToolUnion[];
  readonly instruction: string;
  readonly readAnswer: (input: unknown) => Submission;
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
 * `logLead` is what the LogLead MCP server says about itself.
 *
 * @throws Error if `background` has no scenario named like the task's.
 */
export function buildPrompt(
  task: OpenRcaTask,
  background: Background,
  limits: Limits,
  logLead: LogLead,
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
    "There is some domain knowledge for you:",
    domain,
    background.rules,
    answer(task.candidates !== undefined),
  ].join("\n\n");
  const tools = [bashTool, submitAnswerTool(task.candidates), ...logLeadTools(logLead)];
  return {
    system,
    tools,
    instruction: firstMessage(task.instruction),
    readAnswer: (input) => readSubmission(input, task),
    sha256: promptSha256(system, tools),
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

/** The first user message, which holds the issue. */
export function firstMessage(instruction: string): string {
  return `The issue you are going to solve is:\n\n${instruction}\n\nSolve the issue step-by-step.`;
}

/** The SHA-256 of the system prompt and the tools, which are the same for every task of a scenario. */
export function promptSha256(
  system: string,
  tools: readonly Anthropic.Messages.ToolUnion[],
): string {
  return createHash("sha256").update(JSON.stringify({ system, tools })).digest("hex");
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
