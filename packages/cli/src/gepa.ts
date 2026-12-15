/**
 * GEPA (Agrawal et al., 2025, arXiv:2507.19457) as a method of `evorca
 * optimize`, with `LESSONS.md` of the `skills` agent's library as the one text
 * that it evolves.
 *
 * It runs `gepa.optimize` of the GEPA library itself, 0.1.4 as
 * `gepa/uv.lock` pins it, in a Python process that uv starts, and answers that
 * process's requests. GEPA's loop, its Pareto selection of a parent, its
 * minibatches of train tasks, its reflection prompt, and its acceptance rule
 * stay GEPA's. Each evaluation that GEPA asks for goes through the driver, so
 * it runs in the agent's containers and reuses every result on disk. Each
 * reflection goes through the driver's model proxy, and a resume reuses the
 * answer to a prompt that it already sent. GEPA keeps its own state in
 * `gepa/` of the method's folder, so a resume continues its loop.
 *
 * A reflection sees, for each task of the minibatch, the instruction, the
 * agent's commands, its last words and its answer, the score, and the
 * benchmark's feedback, which for OpenRCA names the true root cause.
 *
 * @module
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isRecord } from "./models.js";
import {
  BudgetSpent,
  itemKey,
  lessonsFile,
  libraryHash,
  type Item,
  type ItemResult,
  type Method,
  type MethodContext,
  type ProposalSession,
} from "./optimization.js";

/**
 * The options of GEPA: the train tasks of a minibatch, and the most that one
 * reflection may spend in US dollars. `library` records GEPA's other settings,
 * which are the defaults of `gepa.optimize`.
 */
export type GepaOptions = {
  readonly minibatch: number;
  readonly reflectionBudgetUsd: number;
  readonly library: string;
};

const defaults: GepaOptions = {
  minibatch: 3,
  reflectionBudgetUsd: 1,
  library:
    "gepa 0.1.4: pareto selection, instance frontier, skip perfect scores, epoch-shuffled minibatches, no merge, strict improvement, default reflection prompt",
};

const project = fileURLToPath(new URL("../gepa/", import.meta.url));

// The decisions of GEPA's loop that the record keeps.
const keptEvents = new Set([
  "on_candidate_selected",
  "on_minibatch_sampled",
  "on_evaluation_end",
  "on_evaluation_skipped",
  "on_candidate_accepted",
  "on_candidate_rejected",
  "on_valset_evaluated",
  "on_error",
  "on_optimization_end",
]);

// GEPA's reflection prompt shows the current text before the examples, so a
// cache breakpoint there serves every reflection on the same parent.
const examplesMarker = "\n```\n\nThe following are examples";
const markerHead = "\n```\n\n".length;

// The model proxy gives up on a request after 15 minutes.
const requestTimeoutMs = 15 * 60_000;

/** Makes the GEPA method from its options, each with its default if missing. */
export function gepa(options: Readonly<Record<string, unknown>>): Method {
  const settings: GepaOptions = {
    minibatch: positive(options.minibatch) ?? defaults.minibatch,
    reflectionBudgetUsd: positive(options.reflectionBudgetUsd) ?? defaults.reflectionBudgetUsd,
    library: defaults.library,
  };
  return { options: settings, run: (context) => run(context, settings) };
}

async function run(context: MethodContext, settings: GepaOptions): Promise<void> {
  const seed = context.record().candidates[0];
  if (seed === undefined) throw new Error("The record has no seed library.");
  const runDir = join(context.dir, "gepa");
  await mkdir(runDir, { recursive: true });
  const settingsPath = join(context.dir, "gepa.json");
  await writeFile(
    settingsPath,
    `${JSON.stringify(
      {
        seed: seed.files,
        train: context.train.map(itemKey),
        validation: context.validation.map(itemKey),
        minibatch: settings.minibatch,
        runDir,
        seedValue: context.record().seed,
      },
      null,
      2,
    )}\n`,
  );
  const child = spawn(
    "uv",
    ["run", "--frozen", "--project", project, "python", join(project, "bridge.py"), settingsPath],
    {
      env: { ...process.env, UV_PROJECT_ENVIRONMENT: join(context.cacheDir, "gepa", "venv") },
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
  const spawned = new Promise<Error | undefined>((resolve) => {
    child.on("spawn", () => resolve(undefined));
    child.on("error", resolve);
  });
  const stopChild = () => child.kill();
  context.signal.addEventListener("abort", stopChild, { once: true });

  const loop = { parent: undefined as number | undefined, proposal: null as number | null };
  let limit: BudgetSpent["reason"] | undefined;
  let failure: { readonly error: unknown } | undefined;
  try {
    const error = await spawned;
    if (error !== undefined) throw new Error(`GEPA needs uv on the PATH: ${error.message}`);
    for await (const line of createInterface({ input: child.stdout })) {
      const message: unknown = JSON.parse(line);
      if (!isRecord(message)) continue;
      if (message.type === "event") {
        await noteEvent(context, loop, message);
        continue;
      }
      if (message.type === "stopped") {
        limit = message.reason === "metric-calls" ? "metric-calls" : "usd";
        continue;
      }
      if (message.type === "done") continue;
      let reply: unknown;
      try {
        if (message.type === "remaining") {
          const left = context.remaining();
          if (left.metricCalls < settings.minibatch) limit = "metric-calls";
          else if (left.usd <= 0) limit = "usd";
          reply = { spent: limit !== undefined };
        } else if (message.type === "evaluate") {
          reply = await evaluate(context, loop, message);
        } else if (message.type === "reflect") {
          reply = await reflect(context, loop, settings, String(message.prompt));
        } else throw new Error(`GEPA sent an unknown request: ${line.slice(0, 200)}`);
      } catch (error: unknown) {
        if (!(error instanceof BudgetSpent)) throw error;
        limit = error.reason;
        reply = { stop: error.reason };
      }
      child.stdin.write(`${JSON.stringify(reply)}\n`);
    }
  } catch (error: unknown) {
    failure = { error };
    child.kill();
  } finally {
    context.signal.removeEventListener("abort", stopChild);
  }
  const code = await exited;
  context.signal.throwIfAborted();
  if (failure !== undefined) throw failure.error;
  if (code !== 0)
    throw new Error(`GEPA's process exited with code ${code}. Its lines above say why.`);
  if (limit !== undefined) throw new BudgetSpent(limit);
}

type Loop = { parent: number | undefined; proposal: number | null };

async function evaluate(
  context: MethodContext,
  loop: Loop,
  message: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  const text = isRecord(message.candidate) ? message.candidate[lessonsFile] : undefined;
  const files = { [lessonsFile]: typeof text === "string" ? text : "" };
  const known = context
    .record()
    .candidates.find((candidate) => candidate.hash === libraryHash(files));
  const candidate =
    known ??
    (await context.addCandidate(
      files,
      loop.parent === undefined ? [] : [loop.parent],
      loop.proposal,
    ));
  const items = (Array.isArray(message.items) ? message.items : []).map(parseItem);
  const before = context.remaining().metricCalls;
  const results = await context.evaluate(candidate, items);
  const paid = before - context.remaining().metricCalls;
  // GEPA asks for traces on validation tasks too, though only a train
  // minibatch reaches its reflection, so a validation task gets no record.
  const train = new Set(context.train.map(itemKey));
  const records =
    message.captureTraces === true
      ? await Promise.all(
          results.map((result) => (train.has(itemKey(result)) ? recordOf(context, result) : null)),
        )
      : [];
  return {
    results: results.map((result, at) => ({
      score: result.metrics[context.metric] ?? 0,
      output: result.outcome,
      record: records[at] ?? null,
    })),
    paid,
  };
}

async function reflect(
  context: MethodContext,
  loop: Loop,
  settings: GepaOptions,
  prompt: string,
): Promise<unknown> {
  const promptSha256 = createHash("sha256").update(prompt).digest("hex");
  const proposals = context.record().proposals;
  const earlier = proposals.findIndex(
    (proposal) => proposal.status === "ended" && proposal.promptSha256 === promptSha256,
  );
  if (earlier >= 0) {
    loop.proposal = earlier;
    return { text: proposals[earlier]?.text ?? "" };
  }
  const parents = loop.parent === undefined ? [] : [loop.parent];
  const { index, record } = await context.propose(
    settings.reflectionBudgetUsd,
    async (session) => ({
      text: await askModel(context, session, prompt),
      parents,
      promptSha256,
    }),
  );
  loop.proposal = index;
  return { text: record.text };
}

/**
 * Sends GEPA's reflection prompt as it is, in two blocks: the current text
 * with a cache breakpoint, and the examples with the instructions.
 */
async function askModel(
  context: MethodContext,
  session: ProposalSession,
  prompt: string,
): Promise<string> {
  await writeFile(join(session.dir, "prompt.md"), prompt);
  const at = prompt.indexOf(examplesMarker);
  const split =
    at < 0 ? [prompt] : [prompt.slice(0, at + markerHead), prompt.slice(at + markerHead)];
  const content = split.map((text, index) =>
    index === 0 && split.length > 1
      ? { type: "text" as const, text, cache_control: { type: "ephemeral" as const } }
      : { type: "text" as const, text },
  );
  const response = await session.client.messages.create(
    {
      model: session.model,
      max_tokens: 32_000,
      messages: [{ role: "user", content }],
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: session.effort },
    },
    { signal: context.signal, timeout: requestTimeoutMs },
  );
  await writeFile(join(session.dir, "response.json"), `${JSON.stringify(response, null, 2)}\n`);
  return response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

async function noteEvent(
  context: MethodContext,
  loop: Loop,
  message: Readonly<Record<string, unknown>>,
): Promise<void> {
  const { type: _, name, candidate, parent_candidate: parentCandidate, ...fields } = message;
  const idOf = (value: unknown) => {
    const text = isRecord(value) ? value[lessonsFile] : undefined;
    const hash = libraryHash({ [lessonsFile]: typeof text === "string" ? text : "" });
    return context.record().candidates.find((known) => known.hash === hash)?.id;
  };
  const id = candidate === undefined ? undefined : idOf(candidate);
  if (name === "on_candidate_selected") loop.parent = id;
  if (typeof name !== "string" || !keptEvents.has(name)) return;
  const { outputs: _outputs, ...kept } = fields;
  const parent = parentCandidate === undefined ? {} : { parentCandidate: idOf(parentCandidate) };
  await context.note({
    gepa: name,
    ...(id === undefined ? {} : { candidate: id }),
    ...parent,
    ...kept,
  });
}

/**
 * What GEPA's reflection reads of one train task: the instruction, what the
 * agent did and answered, and how the answer scored, with the benchmark's
 * feedback.
 */
async function recordOf(
  context: MethodContext,
  result: ItemResult,
): Promise<Record<string, string>> {
  const dir = context.taskDir(result);
  const read = (file: string) => readFile(join(dir, "out", file), "utf8").catch(() => undefined);
  const prediction = (await read("prediction.json"))?.trim() ?? "The agent gave no answer.";
  const feedback = await context.feedback(result);
  const score = result.metrics[context.metric] ?? 0;
  return {
    Inputs: context.task(result).instruction,
    "Generated Outputs": `${digestOf((await read("trajectory.jsonl")) ?? "")}\n\nThe answer:\n${prediction}`,
    Feedback: `The task ended with ${result.outcome}, and the answer scored ${score} for ${context.metric}. The scoring of this task: ${JSON.stringify(feedback)}`,
  };
}

const maxCommandChars = 300;
const maxCommandsChars = 3000;
const maxWordsChars = 1500;

/** The agent's commands, cut to fit, and the text of its last response. */
function digestOf(trajectory: string): string {
  const commands: string[] = [];
  let words = "";
  for (const line of trajectory.split("\n")) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event)) continue;
    if (event.type === "tool" && isRecord(event.input)) {
      const input = event.input;
      const shown = typeof input.command === "string" ? input.command : JSON.stringify(input);
      commands.push(`${event.name}: ${shown.slice(0, maxCommandChars)}`);
    }
    if (
      event.type === "response" &&
      isRecord(event.message) &&
      Array.isArray(event.message.content)
    ) {
      const text = event.message.content
        .flatMap((block: unknown) =>
          isRecord(block) && block.type === "text" && typeof block.text === "string"
            ? [block.text]
            : [],
        )
        .join("\n");
      if (text !== "") words = text;
    }
  }
  let shown = "";
  for (const [index, command] of commands.entries()) {
    if (shown.length + command.length > maxCommandsChars) {
      shown += `... and ${commands.length - index} more steps\n`;
      break;
    }
    shown += `${command}\n`;
  }
  const last = words === "" ? "" : `\nThe agent's last words:\n${words.slice(0, maxWordsChars)}`;
  return `The agent's steps:\n${shown || "None.\n"}${last}`;
}

function parseItem(value: unknown): Item {
  const text = String(value);
  const at = text.lastIndexOf(":");
  return { scenario: text.slice(0, at), row: Number(text.slice(at + 1)) };
}

function positive(value: unknown): number | undefined {
  return typeof value === "number" && value > 0 ? value : undefined;
}
