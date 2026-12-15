/**
 * Meta-Harness (Lee et al., 2026, arXiv:2603.28052) as a method of `evorca
 * optimize`, with the skill library of an agent that keeps skills as the
 * harness.
 *
 * As in the paper's Algorithm 1, it evaluates the seed, and then, in each
 * iteration, a proposer model reads a filesystem that holds the library,
 * the scores, and the execution traces of every earlier candidate, and writes
 * a new library. A library that passes the interface check is evaluated and
 * joins the history. The paper imposes no rule for choosing a parent, so the
 * proposer chooses what to build on.
 *
 * The proposer is the run's model in a tool loop of this process, with tools
 * that list, read, and search the workspace and write only in `new/`. The
 * workspace holds the train tasks of each candidate: their scores, the
 * agent's trajectory and answer, and the benchmark's feedback. It never holds
 * a validation or test task. Each candidate runs on the train and validation
 * tasks in one evaluation, and the driver picks the best candidate by its
 * validation mean.
 *
 * @module
 */
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { budgetExhaustedError } from "./models.js";
import {
  itemKey,
  libraryHash,
  libraryProblems,
  meanOf,
  reusable,
  type Candidate,
  type Files,
  type ItemResult,
  type Method,
  type MethodContext,
  type ProposalResult,
  type ProposalSession,
} from "./optimization.js";

/**
 * The options of Meta-Harness: the number of proposals, the most model turns
 * of one proposal, and the most that one proposal may spend in US dollars.
 */
export type MetaHarnessOptions = {
  readonly iterations: number;
  readonly maxTurns: number;
  readonly proposalBudgetUsd: number;
};

const defaults: MetaHarnessOptions = { iterations: 10, maxTurns: 80, proposalBudgetUsd: 5 };

/** Makes the Meta-Harness method from its options, each with its default if missing. */
export function metaHarness(options: Readonly<Record<string, unknown>>): Method {
  const settings: MetaHarnessOptions = {
    iterations: count(options.iterations) ?? defaults.iterations,
    maxTurns: count(options.maxTurns) ?? defaults.maxTurns,
    proposalBudgetUsd: count(options.proposalBudgetUsd) ?? defaults.proposalBudgetUsd,
  };
  return { options: settings, run: (context) => run(context, settings) };
}

async function run(context: MethodContext, settings: MetaHarnessOptions): Promise<void> {
  const search = [...context.train, ...context.validation];
  const seed = context.record().candidates[0];
  if (seed === undefined) throw new Error("The record has no seed library.");
  await context.evaluate(seed, search);
  for (let iteration = 1; iteration <= settings.iterations; iteration += 1) {
    const ended = context
      .record()
      .proposals.flatMap((proposal, index) => (proposal.status === "ended" ? [index] : []));
    const earlier = ended[iteration - 1];
    const { index, record } =
      earlier === undefined
        ? await context.propose(settings.proposalBudgetUsd, (session) =>
            proposeLibrary(context, session, settings, iteration),
          )
        : { index: earlier, record: context.record().proposals[earlier] };
    if (record === undefined || record.files === null || record.problems.length > 0) {
      console.log(`Proposal ${index} gave no library to evaluate: ${record?.problems.join(" ")}`);
      continue;
    }
    const child = await context.addCandidate(record.files, record.parents, index);
    console.log(`Proposal ${index} gave candidate ${child.id}. Evaluating it.`);
    await context.evaluate(child, search);
  }
}

/** One proposal: build the workspace, run the proposer, and check what it wrote. */
async function proposeLibrary(
  context: MethodContext,
  session: ProposalSession,
  settings: MetaHarnessOptions,
  iteration: number,
): Promise<ProposalResult> {
  const root = context.dir;
  await writeHistory(context, root);
  await rm(join(root, "new"), { recursive: true, force: true });
  await mkdir(join(root, "new"));
  const transcript = join(session.dir, "transcript.jsonl");
  const log = (event: Readonly<Record<string, unknown>>) =>
    writeFile(transcript, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, {
      flag: "a",
    });
  const brief = briefOf(context, iteration, settings.iterations);
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: brief }];
  await log({ type: "user", content: brief });
  let finish: { readonly parents: readonly number[]; readonly summary: string } | undefined;
  let lastText = "";
  let end = "turns";
  for (let turn = 1; turn <= settings.maxTurns && finish === undefined; turn += 1) {
    context.signal.throwIfAborted();
    let response: Anthropic.Message;
    try {
      response = await session.client.messages.create(
        {
          model: session.model,
          max_tokens: 32_000,
          system: [
            {
              type: "text",
              text: systemPrompt(context.metric),
              cache_control: { type: "ephemeral" },
            },
          ],
          tools,
          messages,
          thinking: { type: "adaptive", display: "summarized" },
          output_config: { effort: session.effort },
          cache_control: { type: "ephemeral" },
        },
        { signal: context.signal, timeout: requestTimeoutMs },
      );
    } catch (error: unknown) {
      if (
        !JSON.stringify(error).includes(budgetExhaustedError) &&
        !String(error).includes(budgetExhaustedError)
      ) {
        throw error;
      }
      end = "budget";
      break;
    }
    await log({ type: "response", turn, message: response });
    messages.push({ role: "assistant", content: response.content });
    const uses = response.content.filter((block) => block.type === "tool_use");
    lastText =
      response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n") ||
      lastText;
    if (uses.length === 0) {
      end = "no-tool";
      break;
    }
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const use of uses) {
      const input = (use.input ?? {}) as Record<string, unknown>;
      let output: string;
      let isError = false;
      try {
        if (use.name === "finish") {
          finish = {
            parents: Array.isArray(input.parents) ? input.parents.filter(Number.isInteger) : [],
            summary: typeof input.summary === "string" ? input.summary : "",
          };
          output = "Finished.";
        } else output = await runTool(root, use.name, input);
      } catch (error: unknown) {
        output = error instanceof Error ? error.message : String(error);
        isError = true;
      }
      await log({ type: "tool", turn, name: use.name, input, output, isError });
      results.push({
        type: "tool_result",
        tool_use_id: use.id,
        content: output,
        is_error: isError,
      });
    }
    messages.push({ role: "user", content: results });
    if (finish !== undefined) end = "finish";
  }
  const files = await readLibrary(join(root, "new"));
  const known = context
    .record()
    .candidates.find((candidate) => candidate.hash === libraryHash(files));
  const problems = [
    ...libraryProblems(files),
    ...(known === undefined ? [] : [`The library is the same as candidate ${known.id}.`]),
  ];
  const ids = new Set(context.record().candidates.map((candidate) => candidate.id));
  await log({ type: "end", end, problems });
  return {
    text: finish?.summary ?? lastText,
    files,
    problems,
    parents: (finish?.parents ?? []).filter((id) => ids.has(id)),
  };
}

/**
 * Writes `history/candidate-NNN/` for each candidate with a result on every
 * train task: its library, `scores.json`, and a folder per train task with
 * what the agent read, did, and answered, and the benchmark's feedback. A
 * candidate's folder never changes once written, so it is written once.
 */
async function writeHistory(context: MethodContext, root: string): Promise<void> {
  const record = context.record();
  for (const candidate of record.candidates) {
    const folder = join(root, "history", `candidate-${String(candidate.id).padStart(3, "0")}`);
    const { found, missing } = reusable(record, candidate.id, context.train);
    if (missing.length > 0 || (await exists(join(folder, "scores.json")))) continue;
    await rm(folder, { recursive: true, force: true });
    await writeFiles(join(folder, "library"), candidate.files);
    const results = context.train.flatMap((item) => found.get(itemKey(item)) ?? []);
    for (const result of results) {
      const taskDir = context.taskDir(result);
      const target = join(
        folder,
        "tasks",
        `${result.scenario}-${String(result.row).padStart(3, "0")}`,
      );
      await mkdir(target, { recursive: true });
      const copies = {
        "task.json": join(taskDir, "task.json"),
        "prediction.json": join(taskDir, "out", "prediction.json"),
        "trajectory.jsonl": join(taskDir, "out", "trajectory.jsonl"),
        "summary.json": join(taskDir, "out", "summary.json"),
      };
      for (const [name, from] of Object.entries(copies)) {
        if (await exists(from)) await cp(from, join(target, name));
      }
      const feedback = await context.feedback(result);
      await writeFile(join(target, "feedback.json"), `${JSON.stringify(feedback, null, 2)}\n`);
    }
    const proposal = candidate.proposal === null ? undefined : record.proposals[candidate.proposal];
    const scores = {
      candidate: candidate.id,
      parents: candidate.parents,
      proposal: proposal?.text ?? "The seed library.",
      metric: context.metric,
      trainMean: meanOf(results, context.metric),
      tasks: results.map(({ scenario, row, outcome, metrics, costUsd }) => ({
        task: `${scenario}-${String(row).padStart(3, "0")}`,
        outcome,
        metrics,
        costUsd,
      })),
    };
    await writeFile(join(folder, "scores.json"), `${JSON.stringify(scores, null, 2)}\n`);
  }
}

function briefOf(context: MethodContext, iteration: number, iterations: number): string {
  const record = context.record();
  const rows = record.candidates.map((candidate: Candidate) => {
    const { found, missing } = reusable(record, candidate.id, context.train);
    const results: ItemResult[] = context.train.flatMap((item) => found.get(itemKey(item)) ?? []);
    const mean =
      missing.length === 0 ? meanOf(results, context.metric)?.toFixed(3) : "not evaluated";
    const answered = results.filter((result) => result.outcome === "answered").length;
    const cost = results.reduce((sum, result) => sum + result.costUsd, 0) / (results.length || 1);
    const parents = candidate.parents.length === 0 ? "-" : candidate.parents.join(", ");
    return `| ${candidate.id} | ${parents} | ${mean} | ${answered}/${results.length} | $${cost.toFixed(2)} |`;
  });
  return [
    `Iteration ${iteration} of ${iterations}. Write the next library in new/, then call finish.`,
    "",
    `The candidates so far, with the mean ${context.metric} score over the ${context.train.length} train tasks:`,
    "",
    "| candidate | parents | train mean | answered | cost per task |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}

function systemPrompt(metric: string): string {
  return `You improve the skill library of an agent, as Meta-Harness improves a harness: you read the code, the scores, and the execution traces of every earlier candidate, and then you write one new candidate.

The agent investigates one task at a time: an incident in a software system, with the system's telemetry. It runs in a container and calls a model in a loop, with tools over the telemetry at /data, and submits its answer with a tool. The trajectories show which tools it has. The library is a read-only folder at /skills. The agent's first message shows the start of /skills/LESSONS.md, the list of the library's files, and the start of /skills/README.md, and the agent can run the library's scripts. It cannot change the library, and it never sees this workspace, the scores, or the feedback.

The goal is a library that raises the agent's mean ${metric} score on tasks of the same systems that it has not seen. Each candidate runs on the train tasks, whose results you see, and on validation tasks, whose results you never see and which choose the best candidate. So write what holds on any task: how a kind of failure shows in the telemetry, how to tell two kinds apart, and scripts that compute what the agent needs quickly and correctly. Never write the answer of a task, its time window, or a conclusion about one component in one incident. Such a lesson helps no unseen task and misleads the agent.

Your tools work in this workspace:
- history/candidate-NNN/library/ holds the files of candidate NNN. candidate-000 is the seed.
- history/candidate-NNN/scores.json holds the candidate's outcome, score, and cost on each train task, its mean, its parents, and the summary of the proposal that wrote it.
- history/candidate-NNN/tasks/<task>/ holds one train task of that candidate: task.json, what the agent read; feedback.json, how the task is scored, with the true answer; prediction.json, the agent's answer; trajectory.jsonl, every model response and tool call of the agent; summary.json, how the task ended and what it cost.
- new/ is where you write the new library. It starts empty, and it is the only place that you can write.

Work this way. List history, and read the scores of every candidate. Read the trajectories of the tasks that scored low, and of tasks where candidates differ, and find what the agent did wrong or slowly, and why. Then write the whole new library in new/: copy the files of a candidate that you build on and change them, or write new ones. Keep LESSONS.md short and general, and README.md current, with one entry per script: its file, what it does, and how to call it. You cannot run code, so read each script with care: it must run in the agent's container on the telemetry's files, as the trajectories show the agent running code, and fail with a clear message on a file that it does not expect. The library may have at most 50 files, 64 KiB per file, and 256 KiB in all. Then call finish with the candidates that you built on and a summary of what you changed and why.`;
}

const pathProperty = { type: "string", description: "A path relative to the workspace." } as const;

const tools: Anthropic.Tool[] = [
  {
    name: "list",
    description: "Lists the files under a folder of the workspace, with their sizes in bytes.",
    input_schema: { type: "object", properties: { path: pathProperty }, required: ["path"] },
  },
  {
    name: "read",
    description:
      "Reads lines of a text file, numbered from 1. Without offset and limit, it reads the first 300 lines. Long lines are cut at 2,000 characters.",
    input_schema: {
      type: "object",
      properties: {
        path: pathProperty,
        offset: { type: "integer", description: "The first line to read, from 1." },
        limit: { type: "integer", description: "The most lines to read." },
      },
      required: ["path"],
    },
  },
  {
    name: "search",
    description:
      "Searches the files under a folder or a file for lines that match a JavaScript regular expression, and lists up to 200 as file:line: text.",
    input_schema: {
      type: "object",
      properties: { pattern: { type: "string" }, path: pathProperty },
      required: ["pattern", "path"],
    },
  },
  {
    name: "write",
    description: "Writes a text file under new/, and creates its folders.",
    input_schema: {
      type: "object",
      properties: { path: pathProperty, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
  {
    name: "copy",
    description: "Copies a file or a folder of the workspace to a path under new/.",
    input_schema: {
      type: "object",
      properties: { from: pathProperty, to: pathProperty },
      required: ["from", "to"],
    },
  },
  {
    name: "delete",
    description: "Deletes a file or a folder under new/.",
    input_schema: { type: "object", properties: { path: pathProperty }, required: ["path"] },
  },
  {
    name: "finish",
    description:
      "Ends the proposal once new/ holds the whole library. Name the candidates that you built on, and summarize what you changed and why.",
    input_schema: {
      type: "object",
      properties: {
        parents: { type: "array", items: { type: "integer" } },
        summary: { type: "string" },
      },
      required: ["parents", "summary"],
    },
  },
];

const maxOutputChars = 30_000;
// The model proxy gives up on a request after 15 minutes.
const requestTimeoutMs = 15 * 60_000;
const maxListed = 400;
const maxMatches = 200;

/**
 * Runs one tool of the proposer in the workspace at `root`, and returns its
 * output.
 *
 * @throws Error for an unknown tool, a path outside the workspace, a write
 *   outside `new/`, or a file that cannot be read.
 */
export async function runTool(
  root: string,
  name: string,
  input: Readonly<Record<string, unknown>>,
): Promise<string> {
  const text = (key: string) => {
    const value = input[key];
    if (typeof value !== "string") throw new Error(`${name} needs ${key} as a string.`);
    return value;
  };
  switch (name) {
    case "list": {
      const files = await walk(inside(root, text("path")));
      const lines = files
        .slice(0, maxListed)
        .map((file) => `${relative(root, file.path)} ${file.bytes}`);
      const more =
        files.length > maxListed ? [`... and ${files.length - maxListed} more files`] : [];
      return [...lines, ...more].join("\n") || "No files.";
    }
    case "read": {
      const lines = (await readFile(inside(root, text("path")), "utf8")).split("\n");
      const offset = Math.max(1, Number(input.offset ?? 1));
      const limit = Math.max(1, Number(input.limit ?? 300));
      const shown = lines
        .slice(offset - 1, offset - 1 + limit)
        .map(
          (line, at) =>
            `${offset + at}\t${line.length > 2000 ? `${line.slice(0, 2000)} ...` : line}`,
        );
      return cut(`${shown.join("\n")}\n(${lines.length} lines in all)`);
    }
    case "search": {
      const pattern = new RegExp(text("pattern"));
      const matches: string[] = [];
      for (const file of await walk(inside(root, text("path")))) {
        const lines = (await readFile(file.path, "utf8")).split("\n");
        for (const [at, line] of lines.entries()) {
          if (!pattern.test(line)) continue;
          matches.push(`${relative(root, file.path)}:${at + 1}: ${line.slice(0, 300)}`);
          if (matches.length >= maxMatches) return cut(matches.join("\n"));
        }
      }
      return cut(matches.join("\n") || "No match.");
    }
    case "write": {
      const path = writable(root, text("path"));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text("content"));
      return `Wrote ${relative(root, path)}.`;
    }
    case "copy": {
      const to = writable(root, text("to"));
      await mkdir(dirname(to), { recursive: true });
      await cp(inside(root, text("from")), to, { recursive: true });
      return `Copied to ${relative(root, to)}.`;
    }
    case "delete": {
      const path = writable(root, text("path"));
      await rm(path, { recursive: true, force: true });
      return `Deleted ${relative(root, path)}.`;
    }
    default:
      throw new Error(`No tool ${name}.`);
  }
}

function inside(root: string, path: string): string {
  const full = resolve(root, path);
  const rel = relative(root, full);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${path} is outside the workspace.`);
  return full;
}

function writable(root: string, path: string): string {
  const full = inside(root, path);
  const rel = relative(join(root, "new"), full);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel))
    throw new Error(`${path} is not under new/.`);
  return full;
}

async function walk(path: string): Promise<{ readonly path: string; readonly bytes: number }[]> {
  const info = await stat(path);
  if (info.isFile()) return [{ path, bytes: info.size }];
  const entries = await readdir(path, { recursive: true, withFileTypes: true });
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const file = join(entry.parentPath, entry.name);
        return { path: file, bytes: (await stat(file)).size };
      }),
  );
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

async function readLibrary(folder: string): Promise<Files> {
  const files: Record<string, string> = {};
  for (const file of await walk(folder))
    files[relative(folder, file.path)] = await readFile(file.path, "utf8");
  return files;
}

async function writeFiles(folder: string, files: Files): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), text);
  }
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

function cut(text: string): string {
  return text.length > maxOutputChars
    ? `${text.slice(0, maxOutputChars)}\n... cut at ${maxOutputChars} characters`
    : text;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && value > 0 ? value : undefined;
}
