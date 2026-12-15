/**
 * The `evorca` command, which `pnpm evorca` runs from the repository root.
 * Without arguments, `evorca` opens the interactive shell full screen, and
 * exits with code 1 when stdin or stdout is not a terminal. It loads the shell
 * on demand, so the other commands never load OpenTUI's native library. The
 * shell's `/benchmark` runs `openrca` evaluations in the shell's process.
 * `evorca fetch` downloads the data of a benchmark's scenarios, the answer keys
 * and the telemetry, into `data/benchmarks/<benchmark>/<scenario>/` at the
 * repository root.
 * `evorca reproduce` downloads only the answer keys of those scenarios, checks
 * that evorca reproduces the scores that the benchmark publishes, and keeps the
 * scorer's checkout and environment in `.cache/` at the repository root.
 * Both read the files of each dataset archive given as `--archive=<path>` from
 * that copy on disk instead of downloading them.
 * `evorca evaluate` runs an agent from `agents/` on those scenarios, one Docker
 * container per task, scores its answers, and keeps each run in
 * `data/runs/<benchmark>/<scenario>/`. In a terminal, it shows the run in the
 * view of `evorca watch` unless `--plain` asks for lines. On SIGINT or
 * SIGTERM, it stops the run and exits with 130 or 143. `evorca optimize`
 * improves the library of the `skills` agent with a method, evaluating each
 * candidate as `evorca evaluate` does, and keeps each optimization in
 * `data/optimizations/<benchmark>/`. `evorca report` prints
 * the summary of finished runs from those folders. `evorca watch` shows a run
 * full screen while it runs, from its folder, and follows the newest run
 * without a run ID. With the ID of a run that does not exist, it exits with
 * code 1.
 *
 * The command takes the real API keys from `ANTHROPIC_API_KEY` and
 * `FIREWORKS_API_KEY` and then deletes the variables, so no Docker command,
 * container, or evaluator that it starts inherits a key. `pnpm evorca` loads
 * the variables from `.env` at the repository root if the file exists.
 * `EVORCA_UPSTREAM_URL` replaces the API of the model's provider for the model
 * proxy, such as with a mock. It must use https, or http on a loopback
 * address, so the key never crosses a network in clear.
 *
 * @module
 */
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { agents, skillsModes } from "./agents.js";
import type { Benchmark, FileProgress } from "./benchmarks.js";
import { driftRuns } from "./drift.js";
import { evaluate } from "./evaluate.js";
import { efforts, models, providers, type ApiKeys } from "./models.js";
import { openrca } from "./openrca.js";
import { methods, optimize } from "./optimize.js";
import { rcaeval } from "./rcaeval.js";
import { reportRuns } from "./report.js";
import { isRunId, parseRows } from "./runs.js";
import { stopOnSignals } from "./stop.js";
import { missingRun } from "./watch-folder.js";

const apiKeys: ApiKeys = {
  anthropic: process.env[providers.anthropic.keyVariable],
  fireworks: process.env[providers.fireworks.keyVariable],
};
for (const { keyVariable } of Object.values(providers)) delete process.env[keyVariable];

const benchmarks = { openrca, rcaeval } satisfies Record<string, Benchmark>;

type Invocation = {
  readonly benchmark: Benchmark;
  readonly scenarios: readonly string[];
  readonly runIds: readonly string[];
  readonly flags: Flags;
  readonly dataDir: string;
  readonly cacheDir: string;
  readonly runsDir: string;
  readonly agentsDir: string;
};

const commands = {
  async fetch({ benchmark, scenarios, flags, dataDir }: Invocation) {
    const localArchives = flags.archive ?? [];
    await printProgress(benchmark.fetch({ scenarios, dataDir, localArchives }));
  },
  async reproduce({ benchmark, scenarios, flags, dataDir, cacheDir }: Invocation) {
    const { reproduce } = benchmark;
    if (reproduce === undefined) fail(`${benchmark.name} publishes no scores to reproduce.`);
    const localArchives = flags.archive ?? [];
    await printProgress(reproduce.fetch({ scenarios, dataDir, localArchives }));
    if (!(await reproduce.check({ scenarios, dataDir, cacheDir }))) process.exitCode = 1;
  },
  async evaluate({ benchmark, scenarios, flags, runIds: _, ...dirs }: Invocation) {
    const resume = flags.resume === undefined ? undefined : parseRunId(flags.resume, "--resume");
    if (resume !== undefined && flags.runs !== undefined) {
      fail("--runs starts new runs. A resumed run keeps the number of runs it started with.");
    }
    const agent =
      flags.agent === undefined && resume !== undefined
        ? undefined
        : choose(agents, flags.agent, "agent");
    const rows = flags.rows === undefined ? undefined : parseRows(flags.rows, scenarios);
    if (typeof rows === "string") fail(rows);
    const options = {
      ...dirs,
      benchmark,
      scenarios,
      agent,
      runs: flags.runs === undefined ? undefined : parseCount(flags.runs, "--runs"),
      resume,
      skillsFrom:
        flags["skills-from"] === undefined
          ? undefined
          : parseRunId(flags["skills-from"], "--skills-from"),
      skillsMode:
        flags["skills-mode"] === undefined ? undefined : chooseSkillsMode(flags["skills-mode"]),
      seed: readSeed(),
      rows,
      jobs: flags.jobs === undefined ? undefined : parseCount(flags.jobs, "--jobs"),
      model: flags.model === undefined ? undefined : choose(models, flags.model, "model"),
      effort: flags.effort === undefined ? undefined : chooseEffort(flags.effort),
      budgetUsd:
        flags["budget-usd"] === undefined
          ? undefined
          : parseUsd(flags["budget-usd"], "--budget-usd"),
      taskBudgetUsd:
        flags["task-budget-usd"] === undefined
          ? undefined
          : parseUsd(flags["task-budget-usd"], "--task-budget-usd"),
      apiKeys,
      upstreamUrl: readUpstreamUrl(),
    };
    const stop = new AbortController();
    const signals = stopOnSignals(() => {
      console.error("\nStopping. Press ctrl+c again to stop at once.");
      stop.abort();
    });
    const run = (onRun?: (runId: string) => void) =>
      evaluate({ ...options, signal: stop.signal, onRun });
    const fullScreen = !flags.plain && process.stdin.isTTY && process.stdout.isTTY;
    const view = fullScreen ? await import("./evaluate-view.js") : undefined;
    const evaluation =
      view === undefined ? run() : view.evaluateFullScreen({ ...dirs, benchmark, scenarios }, run);
    const ok = await evaluation.finally(() => {
      signals.release();
      const stopSignal = signals.received();
      if (stopSignal !== undefined) process.exit(stopSignal === "SIGINT" ? 130 : 143);
    });
    if (!ok) process.exitCode = 1;
  },
  async optimize({ benchmark, scenarios, flags, runIds: _, ...dirs }: Invocation) {
    const resume = flags.resume === undefined ? undefined : parseRunId(flags.resume, "--resume");
    const fixed = [
      "agent",
      "method",
      "scenario",
      "rows",
      "seed-from",
      "test-runs",
      "iterations",
      "proposal-budget-usd",
      "model",
      "effort",
      "task-budget-usd",
    ] as const;
    const kept = fixed.filter((flag) => flags[flag] !== undefined);
    if (resume !== undefined && kept.length > 0) {
      fail(
        `A resumed optimization keeps its settings, so leave out ${kept.map((flag) => `--${flag}`).join(", ")}.`,
      );
    }
    const method = resume === undefined ? choose(methods, flags.method, "method") : undefined;
    const agent = resume === undefined ? choose(agents, flags.agent, "agent") : undefined;
    const own = (["iterations", "proposal-budget-usd"] as const).filter(
      (flag) => flags[flag] !== undefined,
    );
    if (own.length > 0 && method !== "meta-harness") {
      fail(`${own.map((flag) => `--${flag}`).join(" and ")} apply only to --method=meta-harness.`);
    }
    const rows = flags.rows === undefined ? undefined : parseRows(flags.rows, scenarios);
    if (typeof rows === "string") fail(rows);
    const usd = (
      flag: "budget-usd" | "test-budget-usd" | "task-budget-usd" | "proposal-budget-usd",
    ) => {
      const text = flags[flag];
      return text === undefined ? undefined : parseUsd(text, `--${flag}`);
    };
    const counted = (flag: "max-metric-calls" | "test-runs" | "jobs" | "iterations") => {
      const text = flags[flag];
      return text === undefined ? undefined : parseCount(text, `--${flag}`);
    };
    const jobs = counted("jobs");
    if (jobs !== undefined && jobs > 4) fail("--jobs takes at most 4 for evorca optimize.");
    const budgets = Object.fromEntries(
      Object.entries({
        usd: usd("budget-usd"),
        testUsd: usd("test-budget-usd"),
        metricCalls: counted("max-metric-calls"),
      }).filter(([, value]) => value !== undefined),
    );
    const methodOptions = Object.fromEntries(
      Object.entries({
        iterations: counted("iterations"),
        proposalBudgetUsd: usd("proposal-budget-usd"),
      }).filter(([, value]) => value !== undefined),
    );
    const stop = new AbortController();
    const signals = stopOnSignals(() => {
      console.error("\nStopping. Press ctrl+c again to stop at once.");
      stop.abort();
    });
    const ok = await optimize({
      ...dirs,
      optimizationsDir: optimizationsDirOf(benchmark.name),
      benchmark,
      scenarios,
      agent,
      method,
      methodOptions,
      rows,
      resume,
      seedFrom:
        flags["seed-from"] === undefined
          ? undefined
          : parseRunId(flags["seed-from"], "--seed-from"),
      budgets,
      testRepeats: counted("test-runs"),
      jobs,
      model: flags.model === undefined ? undefined : choose(models, flags.model, "model"),
      effort: flags.effort === undefined ? undefined : chooseEffort(flags.effort),
      taskBudgetUsd: usd("task-budget-usd"),
      seed: readSeed(),
      apiKeys,
      upstreamUrl: readUpstreamUrl(),
      signal: stop.signal,
    }).finally(() => {
      signals.release();
      const stopSignal = signals.received();
      if (stopSignal !== undefined) process.exit(stopSignal === "SIGINT" ? 130 : 143);
    });
    if (!ok) process.exitCode = 1;
  },
  async report({ benchmark, scenarios, runIds, runsDir }: Invocation) {
    if (!(await reportRuns({ benchmark, scenarios, runIds, runsDir }))) process.exitCode = 1;
  },
  async drift({ benchmark, scenarios, runIds, flags, runsDir }: Invocation) {
    const baselineIds = (flags.baseline ?? []).map((id) => parseRunId(id, "--baseline"));
    const ok = await driftRuns({ benchmark, scenarios, baselineIds, runIds, runsDir });
    if (!ok) process.exitCode = 1;
  },
  async watch({ benchmark, scenarios, runIds: [runId], dataDir, runsDir }: Invocation) {
    const missing =
      runId === undefined ? undefined : await missingRun({ runsDir, scenarios }, runId);
    if (missing !== undefined) fail(missing);
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      fail("evorca watch needs an interactive terminal.");
    }
    const { openWatch } = await import("./watch-view.js");
    await openWatch({ benchmark, runsDir, dataDir, scenarios, runId: () => runId });
  },
};

const runIdCounts: Readonly<Record<keyof typeof commands, readonly [min: number, max: number]>> = {
  fetch: [0, 0],
  reproduce: [0, 0],
  evaluate: [0, 0],
  optimize: [0, 0],
  report: [1, Infinity],
  watch: [0, 1],
  drift: [0, Infinity],
};

const usage = [
  "Usage: evorca",
  "       evorca <fetch|reproduce> --benchmark=<benchmark> [--scenario=<scenario>...]",
  "                [--archive=<path>...]",
  "       evorca evaluate --benchmark=<benchmark> --agent=<agent> [--scenario=<scenario>...]",
  "                [--runs=<count>] [--rows=[<scenario>:]<row>,...] [--jobs=<count>]",
  "                [--model=<model>] [--effort=<effort>] [--budget-usd=<dollars>]",
  "                [--task-budget-usd=<dollars>] [--skills-from=<run id>]",
  "                [--skills-mode=<learning|frozen>] [--plain]",
  "       evorca evaluate --benchmark=<benchmark> --resume=<run id> [--scenario=<scenario>...]",
  "                [--jobs=<count>] [--budget-usd=<dollars>] [--plain]",
  "       evorca optimize --benchmark=<benchmark> --agent=<agent> --method=<method>",
  "                [--scenario=<scenario>...]",
  "                --budget-usd=<dollars> --max-metric-calls=<count> --test-budget-usd=<dollars>",
  "                [--rows=[<scenario>:]<row>,...] [--test-runs=<count>] [--jobs=<count>]",
  "                [--iterations=<count>] [--proposal-budget-usd=<dollars>]",
  "                [--seed-from=<optimization id>] [--model=<model>]",
  "                [--effort=<effort>] [--task-budget-usd=<dollars>]",
  "       evorca optimize --benchmark=<benchmark> --resume=<optimization id> [--jobs=<count>]",
  "                [--budget-usd=<dollars>] [--max-metric-calls=<count>] [--test-budget-usd=<dollars>]",
  "       evorca report --benchmark=<benchmark> [--scenario=<scenario>...] <run id>...",
  "       evorca watch --benchmark=<benchmark> [--scenario=<scenario>...] [<run id>]",
  "       evorca drift --benchmark=<benchmark> [--scenario=<scenario>...]",
  "                [--baseline=<run id>...] [<run id>...]",
].join("\n");

const { positionals, values } = parseCommandLine();
if (positionals.length === 0 && Object.keys(values).length === 0) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) fail("evorca needs an interactive terminal.");
  const { openShell } = await import("./shell.js");
  const dirs = dirsOf(openrca.name);
  const upstreamUrl = readUpstreamUrl();
  await openShell({
    ...dirs,
    benchmark: openrca,
    evaluate: (request) =>
      evaluate({
        ...dirs,
        ...request,
        jobs: undefined,
        resume: undefined,
        skillsFrom: undefined,
        skillsMode: undefined,
        apiKeys,
        upstreamUrl,
      }),
  });
} else {
  const [command, ...ids] = positionals;
  if (!isKeyOf(commands, command)) fail(usage);
  const [min, max] = runIdCounts[command];
  if (ids.length < min || ids.length > max) fail(usage);
  const runIds = ids.map((id) => parseRunId(id, `evorca ${command}`));

  const name = choose(benchmarks, values.benchmark, "benchmark");
  const benchmark = benchmarks[name];

  const known = benchmark.scenarios;
  const scenarios = values.scenario ?? known;
  const unknown = scenarios.filter((scenario) => !known.includes(scenario));
  if (unknown.length > 0) {
    fail(`Unknown scenario: ${unknown.join(", ")}. Choose from: ${known.join(", ")}`);
  }

  await commands[command]({ benchmark, scenarios, runIds, flags: values, ...dirsOf(name) });
}

function dirsOf(benchmark: string) {
  const root = new URL("../../../", import.meta.url);
  return {
    dataDir: fileURLToPath(new URL(`data/benchmarks/${benchmark}/`, root)),
    cacheDir: fileURLToPath(new URL(".cache/", root)),
    runsDir: fileURLToPath(new URL(`data/runs/${benchmark}/`, root)),
    agentsDir: fileURLToPath(new URL("agents/", root)),
  };
}

function optimizationsDirOf(benchmark: string): string {
  return fileURLToPath(new URL(`../../../data/optimizations/${benchmark}/`, import.meta.url));
}

async function printProgress(progress: AsyncIterable<FileProgress>) {
  try {
    for await (const { status, path, bytes, sha256 } of progress) {
      const hash = status === "fetching" ? "" : `  sha256 ${sha256}`;
      console.log(`${status}  ${relative(process.cwd(), path)}  ${bytes} bytes${hash}`);
    }
  } catch (error: unknown) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

type Flags = {
  readonly baseline?: readonly string[] | undefined;
  readonly archive?: readonly string[] | undefined;
  readonly agent?: string | undefined;
  readonly runs?: string | undefined;
  readonly rows?: readonly string[] | undefined;
  readonly jobs?: string | undefined;
  readonly resume?: string | undefined;
  readonly "skills-from"?: string | undefined;
  readonly "skills-mode"?: string | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly "budget-usd"?: string | undefined;
  readonly "task-budget-usd"?: string | undefined;
  readonly plain?: boolean | undefined;
  readonly method?: string | undefined;
  readonly scenario?: readonly string[] | undefined;
  readonly "seed-from"?: string | undefined;
  readonly "test-runs"?: string | undefined;
  readonly "test-budget-usd"?: string | undefined;
  readonly "max-metric-calls"?: string | undefined;
  readonly iterations?: string | undefined;
  readonly "proposal-budget-usd"?: string | undefined;
};

function parseCommandLine() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        benchmark: { type: "string" },
        baseline: { type: "string", multiple: true },
        scenario: { type: "string", multiple: true },
        agent: { type: "string" },
        archive: { type: "string", multiple: true },
        runs: { type: "string" },
        rows: { type: "string", multiple: true },
        jobs: { type: "string" },
        resume: { type: "string" },
        "skills-from": { type: "string" },
        "skills-mode": { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        "budget-usd": { type: "string" },
        "task-budget-usd": { type: "string" },
        plain: { type: "boolean" },
        method: { type: "string" },
        "seed-from": { type: "string" },
        "test-runs": { type: "string" },
        "test-budget-usd": { type: "string" },
        "max-metric-calls": { type: "string" },
        iterations: { type: "string" },
        "proposal-budget-usd": { type: "string" },
      },
    });
  } catch (error: unknown) {
    return fail(`${error instanceof Error ? error.message : error}\n${usage}`);
  }
}

function readSeed(): number | undefined {
  const seed = process.env.EVORCA_SEED;
  if (seed === undefined) return undefined;
  if (!/^\d+$/.test(seed) || !Number.isSafeInteger(Number(seed))) {
    fail(`EVORCA_SEED must be a non-negative integer, not ${JSON.stringify(seed)}.`);
  }
  return Number(seed);
}

function parseCount(text: string, flag: string): number {
  if (!/^[1-9]\d*$/.test(text))
    fail(`${flag} must be a positive integer, not ${JSON.stringify(text)}.`);
  return Number(text);
}

function parseUsd(text: string, flag: string): number {
  if (!/^\d+(\.\d+)?$/.test(text) || Number(text) <= 0) {
    fail(`${flag} must be a positive number of US dollars, not ${JSON.stringify(text)}.`);
  }
  return Number(text);
}

function chooseEffort(text: string) {
  const effort = efforts.find((candidate) => candidate === text);
  if (effort === undefined) fail(`Unknown effort: ${text}. Choose from: ${efforts.join(", ")}`);
  return effort;
}

function readUpstreamUrl(): string | undefined {
  const url = process.env.EVORCA_UPSTREAM_URL;
  if (url === undefined) return undefined;
  const parsed = URL.parse(url);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed?.hostname ?? "");
  const secure = parsed?.protocol === "https:" || (parsed?.protocol === "http:" && loopback);
  if (!secure) {
    const allowed = "an https URL, or an http URL on localhost, 127.0.0.1, or [::1]";
    fail(`EVORCA_UPSTREAM_URL must be ${allowed}, not ${JSON.stringify(url)}.`);
  }
  return url;
}

function chooseSkillsMode(text: string) {
  const mode = skillsModes.find((candidate) => candidate === text);
  if (mode === undefined) {
    fail(`--skills-mode takes ${skillsModes.join(" or ")}, not ${JSON.stringify(text)}.`);
  }
  return mode;
}

function parseRunId(text: string, taker: string): string {
  if (!isRunId(text)) {
    fail(`${taker} takes a run ID, such as 20261117T121537Z-random, not ${JSON.stringify(text)}.`);
  }
  return text;
}

function choose<T extends object>(table: T, key: string | undefined, option: string) {
  if (isKeyOf(table, key)) return key;
  const problem = key === undefined ? `Missing --${option}` : `Unknown ${option}: ${key}`;
  return fail(`${problem}. Choose from: ${Object.keys(table).join(", ")}`);
}

function isKeyOf<T extends object>(table: T, key: string | undefined): key is keyof T & string {
  return key !== undefined && Object.hasOwn(table, key);
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
