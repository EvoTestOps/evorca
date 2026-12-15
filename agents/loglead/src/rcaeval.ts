/**
 * The agent's prompt for an RCAEval task: the system prompt, the
 * `submit_answer` tool that takes a ranking of the candidate services, and the
 * first user message, with how the agent reads the ranking. With a writable
 * skill library, the reflection quotes the case's root cause.
 *
 * The prompt holds no domain knowledge beyond the task's instruction and its
 * candidate services. RCA-Agent's background describes OpenRCA's systems, so an
 * RCAEval task never sees it. The environment and the LogLead section are those
 * of the OpenRCA prompt, except that the telemetry is Parquet, and the logs of
 * a case are one file, `/data/logs.parquet`, which
 * {@link rcaEvalLogRootScript} writes as a log root. So is the library, except
 * that the reflection speaks of services and inject times.
 *
 * @module
 */
import type Anthropic from "@anthropic-ai/sdk";
import { submitAnswer } from "./answer.ts";
import {
  bashTool,
  environmentSection,
  firstMessage,
  librarySection,
  logAnalysisSection,
  logLeadTools,
  promptSha256,
  readmeRule,
  reflectionOf,
  type LibraryView,
  type Limits,
  type LogLead,
  type Prompt,
  type Submission,
} from "./prompt.ts";
import { isRecord, type RcaEvalTask } from "./task.ts";

/** The path of the script that writes a case's logs as a LogLead log root. */
export const rcaEvalLogRootScript = "/agent/rcaeval_log_root.py";

/**
 * Builds the prompt for the RCAEval `task`. The system prompt lists the
 * task's candidate services. `logLead` is what the LogLead MCP server says
 * about itself. A `library` is shown as in the OpenRCA prompt, and the
 * feedback of a writable library is the case's root cause,
 * `{"service": ..., "fault": ...}`.
 */
export function buildRcaEvalPrompt(
  task: RcaEvalTask,
  limits: Limits,
  logLead: LogLead,
  library?: LibraryView,
): Prompt {
  const { services } = task.candidates;
  const system = [
    intro,
    environmentSection(limits, parquetTelemetry),
    logAnalysisSection(logLead.instructions, parquetLogs),
    ...(library === undefined ? [] : [librarySection(library, limits)]),
    `## POSSIBLE ROOT CAUSE SERVICES:\n\n${services.map((service) => `- ${service}`).join("\n")}`,
    answer,
  ].join("\n\n");
  const tools = [bashTool, submitRankingTool(services), ...logLeadTools(logLead)];
  const reflection = reflectionOf(library, limits, {
    message: reflectionMessage,
    readFeedback: rootCauseOf,
    placeholder: "{root cause}",
  });
  return {
    system,
    tools,
    instruction: firstMessage(task.instruction, library),
    readAnswer: (input) => readRanking(input, services),
    ...(reflection?.reflection === undefined ? {} : { reflection: reflection.reflection }),
    sha256: promptSha256(system, tools, reflection?.messages),
  };
}

/** The `submit_answer` tool of an RCAEval task, which takes a ranking of `services`. */
export function submitRankingTool(services: readonly string[]): Anthropic.Tool {
  return {
    name: submitAnswer,
    description:
      "Submit your final answer to the issue: the possible root cause services, ranked, the most likely root cause first. Call it once, when you have ranked them. It ends your investigation.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        ranking: {
          type: "array",
          description:
            "The possible root cause services, the most likely root cause first, each at most once.",
          items: { type: "string", enum: services },
        },
      },
      required: ["ranking"],
      additionalProperties: false,
    },
  };
}

/**
 * Reads the input of a `submit_answer` call as RCAEval prediction JSON,
 * `{"ranking": [...]}`. The ranking is valid if it names at least one service,
 * each one of `services` and each once. A rejected ranking keeps the first
 * mention of each of its services as a partial answer.
 */
export function readRanking(input: unknown, services: readonly string[]): Submission {
  const ranking: unknown = isRecord(input) ? input.ranking : undefined;
  if (!Array.isArray(ranking) || ranking.length === 0) {
    return {
      valid: false,
      problems: ["ranking must name at least one service."],
      partial: undefined,
    };
  }
  const problems: string[] = [];
  const kept = new Set<string>();
  for (const service of ranking) {
    if (typeof service !== "string" || !services.includes(service)) {
      problems.push(`${JSON.stringify(service)} is not one of the possible root cause services.`);
    } else if (kept.has(service)) {
      problems.push(`${service} is named more than once.`);
    } else {
      kept.add(service);
    }
  }
  const prediction = JSON.stringify({ ranking: [...kept] });
  if (problems.length === 0) return { valid: true, prediction };
  return { valid: false, problems, partial: kept.size > 0 ? prediction : undefined };
}

const intro =
  "You are a DevOps assistant for failure diagnosis. To solve the given issue, you analyze the telemetry files of the target system by running commands with the bash tool and by analysing its logs with the LogLead tools, and you approximate the answer step-by-step from the results. When you have ranked the possible root cause services, you report the ranking with the submit_answer tool.";

const parquetTelemetry =
  'The telemetry files are Parquet files. Query them with DuckDB, and load only the rows or aggregates that you need into pandas with `.df()`. For example: `python3 -c "import duckdb; duckdb.sql(\\"DESCRIBE SELECT * FROM read_parquet(\'/data/metrics.parquet\')\\").show()"`. DuckDB sets its memory limit and its threads from the container\'s limits, and it spills to `.tmp/` in the working directory, so run it from `/tmp/`.';

const parquetLogs = [
  "- LogLead compares folders of log files, and finds the folder, the file, and the lines that differ from the others. The case keeps its logs in `/data/logs.parquet`, which LogLead does not read, so write the period you need as a log root first:",
  `  \`cd /tmp && python3 ${rcaEvalLogRootScript} --from <Unix seconds> --to <Unix seconds> --slice-seconds 60 --out /tmp/logs\``,
  "  It writes one folder per slice, named by the slice's start and end in Unix seconds, such as `1705699560-1705699620`, with one file per container and one log message per line. Start with the five minutes before and after the inject time, so a slice starts at the inject time and LogLead can compare the slices after it with normal slices. LogLead's analyses of a larger log root can run out of memory. `--containers` takes the names of single containers if the period is too large.",
  '- The containers write their logs in different formats, which LogLead does not always detect, so open the log root with `format` set to `"raw"`.',
  "- Pass the LogLead tools paths under `/tmp/`. LogLead keeps its own files under `/tmp/` too, and all of them count toward your memory.",
  "- A case without `logs.parquet` has no logs. Then LogLead does not apply, and you work from the metrics and the traces.",
];

const answer = [
  "## YOUR ANSWER",
  "",
  "Call submit_answer once, when you have ranked the services. It ends your investigation.",
  "",
  "- Rank the possible root cause services above by how likely each one is the root cause of the failure, the most likely first.",
  "- Name each service at most once.",
  "",
  "The answer is scored by the place of the true root cause service in your ranking. For each k from 1 to 5, it is correct at k if the true root cause service is among the first k services that you name. A service that you leave out ranks below every service that you name.",
].join("\n");

function rootCauseOf(feedback: unknown): string | undefined {
  if (!isRecord(feedback)) return undefined;
  const { service, fault } = feedback;
  if (typeof service !== "string" || typeof fault !== "string") return undefined;
  return `The fault \`${fault}\` was injected into the service \`${service}\`.`;
}

function reflectionMessage(dir: string, steps: number, rootCause: string | undefined): string {
  const rules = [
    "- Save each repeated step as a script that takes its inputs as arguments, such as the time window and the service. Never fix this issue's values in the code.",
    "- A skill holds a method, not a finding. Do not record this issue's answer, its time window, or what you concluded about a service.",
    "- Improve a skill that exists before you add one that overlaps it.",
    readmeRule(dir),
  ];
  const end = `You can make at most ${steps} more tool calls. When you are done, end your turn without calling a tool.`;
  if (rootCause === undefined) {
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
    "Your answer is recorded and cannot change. This issue's root cause was:",
    rootCause.trim(),
    `First compare your ranking with the root cause: say where it put the root cause service, and which evidence led you there. Then improve your skill library in \`${dir}/\` for the next issues of this system.`,
    [
      "- If your ranking put another service first, find the step or the skill that led you there. Fix that skill, or delete it if you cannot make it point to the true root cause on this issue's data. Do not leave a skill as it is after it misled you.",
      "- Add or change a skill only if, run on this issue's data, its output points to the true root cause. Run it, and compare its output with the root cause before you keep it. Delete what fails that check.",
      "- If your ranking put the root cause service first, save the steps that produced the deciding evidence, under the same check.",
      ...rules,
      `- Keep \`${dir}/LESSONS.md\`, a list of at most 20 short lessons about diagnosing this system. Add a lesson when the root cause shows that your reasoning went wrong, or right, in a way that will recur: how a kind of fault shows in the telemetry, how to tell two kinds apart, or which signal marks the service that a fault was injected into. Write each lesson as a rule that holds for other issues. Merge a lesson into one that it overlaps, and correct one that this issue contradicts.`,
      "- A lesson never names this issue's inject time or time window, and never says which service or fault was the answer here.",
      "- Never write the root cause, or anything that only it told you about this one issue, into the library.",
      "- If you cannot verify a change against the root cause, change nothing.",
    ].join("\n"),
    end,
  ].join("\n\n");
}
