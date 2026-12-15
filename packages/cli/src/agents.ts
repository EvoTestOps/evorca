/**
 * The agents that `evorca evaluate` runs, and the Docker container that runs
 * one task of an agent. The container reads the task at `/task.json` and
 * writes its answer, in the prediction JSON of the task's benchmark, to
 * `/out/prediction.json`. It has a read-only root file system and no network,
 * except a network to the model proxy if its agent calls a model. It sees the
 * task's telemetry at `/data` only if its agent needs telemetry, and it never
 * sees the files that hold the answers. If its agent keeps skills, it shares a
 * folder at `/skills` with the other tasks of its scenario in the run.
 *
 * @module
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const containerUser = "65534:65534";

/** The Docker label that holds the run ID on every container that a run starts. */
export const runLabel = "evorca.run";

/**
 * The limits of one task's container: its memory and its `/tmp` folder in MiB,
 * its CPUs, and its processes. `/tmp` lives in memory and counts toward
 * `memoryMiB`.
 */
export type Resources = {
  readonly memoryMiB: number;
  readonly tmpMiB: number;
  readonly cpus: number;
  readonly pids: number;
};

/**
 * How `evorca evaluate` runs an agent. `seesCandidates` adds the task's
 * candidates to `/task.json`. `needsTelemetry` mounts the
 * task's telemetry at `/data`. `needsModel` lets the container call a
 * model through the model proxy. `timeoutSeconds` bounds each task, and
 * `resources` limits its container. `jobs` is how many tasks run at once by
 * default. `keepsSkills` mounts one folder at `/skills` in every task of a
 * scenario in a run. {@link SkillsPhase} says whether the tasks may change it.
 * `folder` names the agent's folder under `agents/`, the agent's name by
 * default, so two agents can run one image with different settings.
 */
export type Agent = {
  readonly seesCandidates: boolean;
  readonly needsTelemetry: boolean;
  readonly needsModel: boolean;
  readonly timeoutSeconds: number;
  readonly resources: Resources;
  readonly jobs: number;
  readonly keepsSkills?: true;
  readonly folder?: string;
};

/**
 * How a run treats the skills of an agent that keeps them.
 *
 * While `learning`, each task may change the folder, so the agent finds on
 * each task what it saved on the tasks before, and it runs one task at a
 * time, because the order of the tasks decides what each one finds. Once a
 * task has answered, the runner shows it the benchmark's feedback on the task,
 * such as OpenRCA's scoring points.
 *
 * A `frozen` run mounts the folder read-only and shows no feedback, so it
 * measures what the skills do on tasks that did not shape them.
 *
 * With `from`, the run starts with a copy of the folder that run `from` left.
 * Without it, the run starts with an empty folder.
 */
export type SkillsPhase = {
  readonly mode: (typeof skillsModes)[number];
  readonly from?: string;
};

/** The modes of {@link SkillsPhase}. */
export const skillsModes = ["learning", "frozen"] as const;

/** The agents by name. Each agent's image builds from `agents/<name>/` at the repository root. */
export const agents = {
  random: {
    seesCandidates: true,
    needsTelemetry: false,
    needsModel: false,
    timeoutSeconds: 60,
    resources: { memoryMiB: 1024, tmpMiB: 64, cpus: 1, pids: 128 },
    jobs: 1,
  },
  react: {
    seesCandidates: true,
    needsTelemetry: true,
    needsModel: true,
    timeoutSeconds: 3600,
    resources: { memoryMiB: 3072, tmpMiB: 1024, cpus: 2, pids: 256 },
    jobs: 2,
  },
  loglead: {
    seesCandidates: true,
    needsTelemetry: true,
    needsModel: true,
    timeoutSeconds: 3600,
    resources: { memoryMiB: 3072, tmpMiB: 1024, cpus: 2, pids: 256 },
    jobs: 2,
  },
  "dspy-react": {
    seesCandidates: true,
    needsTelemetry: true,
    needsModel: true,
    timeoutSeconds: 3600,
    resources: { memoryMiB: 3072, tmpMiB: 1024, cpus: 2, pids: 256 },
    jobs: 2,
  },
  skills: {
    seesCandidates: true,
    needsTelemetry: true,
    needsModel: true,
    timeoutSeconds: 3600,
    resources: { memoryMiB: 3072, tmpMiB: 1024, cpus: 2, pids: 256 },
    jobs: 1,
    keepsSkills: true,
  },
  "loglead-skills": {
    seesCandidates: true,
    needsTelemetry: true,
    needsModel: true,
    timeoutSeconds: 3600,
    resources: { memoryMiB: 3072, tmpMiB: 1024, cpus: 2, pids: 256 },
    jobs: 1,
    keepsSkills: true,
    folder: "loglead",
  },
} satisfies Record<string, Agent>;

/** The name of an agent, such as `random`. */
export type AgentName = keyof typeof agents;

/** An agent's image: a tag that names the hash of the agent's folder, and the Docker image ID. */
export type AgentImage = { readonly tag: string; readonly id: string };

/**
 * Returns the image of the agent in `<agentsDir>/<folder>/`. It builds the
 * image unless an image with the folder's hash exists. The hash covers every
 * file in the folder outside `node_modules`.
 *
 * @throws Error if `docker build` fails.
 */
export async function ensureImage(folder: string, agentsDir: string): Promise<AgentImage> {
  const dir = join(agentsDir, folder);
  const tag = `evorca-agent-${folder}:${(await hashFolder(dir)).slice(0, 12)}`;
  const existing = await run("docker", ["image", "inspect", "--format", "{{.Id}}", tag]).catch(
    () => undefined,
  );
  const built = existing ?? (await run("docker", ["build", "--quiet", "--tag", tag, dir]));
  return { tag, id: built.stdout.trim() };
}

async function hashFolder(dir: string): Promise<string> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .filter((file) => !file.split(sep).includes("node_modules"))
    .sort();
  const hash = createHash("sha256");
  for (const file of files) {
    const contents = await readFile(join(dir, file));
    hash.update(`${file}\0${contents.length}\0`).update(contents);
  }
  return hash.digest("hex");
}

/**
 * Returns the versions of the Docker client and the Docker daemon, or undefined
 * if the daemon does not answer.
 */
export async function dockerVersions(): Promise<
  { readonly client: string; readonly server: string } | undefined
> {
  const format = "{{.Client.Version}} {{.Server.Version}}";
  const versions = await run("docker", ["version", "--format", format]).catch(() => undefined);
  if (versions === undefined) return undefined;
  const [client = "", server = ""] = versions.stdout.trim().split(" ");
  return { client, server };
}

/**
 * Returns the memory of the Docker daemon's machine in MiB, which on Docker
 * Desktop is the memory of its virtual machine.
 *
 * @throws Error if the daemon does not answer.
 */
export async function dockerMemoryMiB(): Promise<number> {
  const info = await run("docker", ["info", "--format", "{{.MemTotal}}"]);
  return Math.floor(Number(info.stdout.trim()) / 2 ** 20);
}

/**
 * How a task's container calls the model: its task network, the proxy's URL,
 * the task's token, the model and effort of the run, and the task's budget.
 */
export type ModelAccess = {
  readonly network: string;
  readonly baseUrl: string;
  readonly token: string;
  readonly model: string;
  readonly effort: string;
  readonly taskBudgetUsd: number;
};

/**
 * One task's container. `runId` labels it, `image` is an image ID, and
 * `taskDir` holds the task's `task.json`. `telemetry` is the folder of the
 * task's telemetry. `skills` is undefined unless the agent keeps skills: `dir`
 * is the folder that the container gets at `/skills`, writable unless
 * `frozen`, and `feedbackDir`, if any, is the folder that it gets read-only at
 * `/feedback`. `model` is undefined unless the agent calls a model.
 * `runContainer` creates the task's `out/` folder in `taskDir`, and the
 * folders of `skills`.
 */
export type TaskContainer = {
  readonly runId: string;
  readonly name: string;
  readonly image: string;
  readonly agent: Pick<Agent, "needsTelemetry" | "timeoutSeconds" | "resources">;
  readonly taskDir: string;
  readonly telemetry: string;
  readonly skills:
    | {
        readonly dir: string;
        readonly frozen: boolean;
        readonly feedbackDir: string | undefined;
      }
    | undefined;
  readonly seed: number;
  readonly model: ModelAccess | undefined;
};

/**
 * Returns the arguments of `docker run` for one task. The container runs as an
 * unprivileged user with no capabilities, a read-only root file system, and the
 * agent's limits on memory, `/tmp`, CPU, and processes. It gets `task.json` at
 * `/task.json`, read-only, and `out/` at `/out`, writable. If the agent needs
 * telemetry, it gets the `telemetry` folder at `/data`, read-only.
 * With `skills`, it gets the skills folder at `/skills`, read-only if frozen,
 * `EVORCA_SKILLS_MODE` set to `frozen` or `learning`, and the feedback folder,
 * if any, at `/feedback`, read-only.
 * The seed is in `EVORCA_SEED`, the agent's timeout in
 * `EVORCA_TASK_TIMEOUT_SECONDS`, and the `evorca.run` label holds the run ID.
 *
 * Without `model`, the container has no network. With `model`, it joins the
 * task's network, and its environment holds the proxy's URL in
 * `ANTHROPIC_BASE_URL`, the task's token in `ANTHROPIC_API_KEY`, and the run's
 * `EVORCA_MODEL`, `EVORCA_EFFORT`, and `EVORCA_TASK_BUDGET_USD`.
 */
export function dockerRunArgs(container: TaskContainer): string[] {
  const { runId, name, image, agent, taskDir, telemetry, skills, seed, model } = container;
  const { memoryMiB, tmpMiB, cpus, pids } = agent.resources;
  const env = [
    `EVORCA_SEED=${seed}`,
    `EVORCA_TASK_TIMEOUT_SECONDS=${agent.timeoutSeconds}`,
    ...(skills === undefined
      ? []
      : [`EVORCA_SKILLS_MODE=${skills.frozen ? "frozen" : "learning"}`]),
    ...(model === undefined
      ? []
      : [
          `ANTHROPIC_BASE_URL=${model.baseUrl}`,
          `ANTHROPIC_API_KEY=${model.token}`,
          `EVORCA_MODEL=${model.model}`,
          `EVORCA_EFFORT=${model.effort}`,
          `EVORCA_TASK_BUDGET_USD=${model.taskBudgetUsd}`,
        ]),
  ];
  const data = agent.needsTelemetry
    ? ["--mount", `type=bind,src=${telemetry},dst=/data,readonly`]
    : [];
  const skillMounts =
    skills === undefined
      ? []
      : [
          "--mount",
          `type=bind,src=${skills.dir},dst=/skills${skills.frozen ? ",readonly" : ""}`,
          ...(skills.feedbackDir === undefined
            ? []
            : ["--mount", `type=bind,src=${skills.feedbackDir},dst=/feedback,readonly`]),
        ];
  return [
    "run",
    "--rm",
    "--init",
    "--name",
    name,
    "--label",
    `${runLabel}=${runId}`,
    "--network",
    model?.network ?? "none",
    "--read-only",
    "--tmpfs",
    `/tmp:rw,noexec,nosuid,size=${tmpMiB}m`,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--user",
    containerUser,
    "--memory",
    `${memoryMiB}m`,
    "--cpus",
    String(cpus),
    "--pids-limit",
    String(pids),
    "--mount",
    `type=bind,src=${join(taskDir, "task.json")},dst=/task.json,readonly`,
    "--mount",
    `type=bind,src=${join(taskDir, "out")},dst=/out`,
    ...data,
    ...skillMounts,
    ...env.flatMap((variable) => ["--env", variable]),
    image,
  ];
}

/**
 * How a task's container ended: it exited, with a null code if a signal ended
 * the `docker run` client, or the runner killed it at the agent's timeout.
 */
export type Exit =
  { readonly kind: "exited"; readonly code: number | null } | { readonly kind: "timeout" };

/**
 * Runs one task's container, writes its stdout and stderr to `logPath`, and
 * returns how it ended. It first creates the task's `out/` folder and the
 * folders of `skills`, and makes `out/` and a skills folder that is not frozen
 * writable by the container's user. It kills the container after the agent's
 * timeout.
 *
 * @throws Error with the log if Docker cannot start the container, which
 *   `docker run` reports with exit code 125.
 */
export async function runContainer(container: TaskContainer, logPath: string): Promise<Exit> {
  const outDir = join(container.taskDir, "out");
  const { skills } = container;
  const writable = skills === undefined || skills.frozen ? [outDir] : [outDir, skills.dir];
  const readable = [skills?.frozen ? skills.dir : undefined, skills?.feedbackDir];
  for (const dir of [...writable, ...readable]) {
    if (dir !== undefined) await mkdir(dir, { recursive: true });
  }
  // The container's user does not own the folders on the host.
  for (const dir of writable) await chmod(dir, 0o777);
  await using log = await open(logPath, "w");
  // Detached, so a ctrl+c in the terminal reaches evorca alone, which then removes the containers.
  const child = spawn("docker", dockerRunArgs(container), {
    stdio: ["ignore", log.fd, log.fd],
    detached: true,
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    execFile("docker", ["kill", container.name], () => {});
  }, container.agent.timeoutSeconds * 1000);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("exit", resolve).once("error", reject);
  }).finally(() => clearTimeout(timer));
  if (timedOut) return { kind: "timeout" };
  if (code === 125) throw new Error(`docker run failed: ${await readFile(logPath, "utf8")}`);
  return { kind: "exited", code };
}

/**
 * What became of one task. Only `answered` scores the agent's prediction. Every
 * other outcome scores the empty prediction `{}`. `budget-exhausted` marks a
 * task that the run's model budget kept from starting or cut short, and
 * `stopped` a task that was running when the run stopped. A resume runs both
 * again.
 */
export type Outcome =
  | "answered"
  | "no-prediction"
  | "invalid-prediction"
  | "nonzero-exit"
  | "timeout"
  | "budget-exhausted"
  | "stopped";

/** Removes every container that carries the run's label, running or not. */
export async function removeRunContainers(runId: string): Promise<void> {
  const filter = `label=${runLabel}=${runId}`;
  const listed = await run("docker", ["ps", "--all", "--quiet", "--filter", filter]);
  const ids = listed.stdout.split("\n").filter((id) => id !== "");
  if (ids.length > 0) await run("docker", ["rm", "--force", ...ids]);
}

/**
 * Returns a task's outcome from how its container ended and the text of
 * `/out/prediction.json`, undefined if the file is missing. `isPrediction`
 * says whether a text is a prediction of the task's benchmark.
 */
export function outcomeOf(
  exit: Exit,
  prediction: string | undefined,
  isPrediction: (text: string) => boolean,
): Outcome {
  if (exit.kind === "timeout") return "timeout";
  if (exit.code !== 0) return "nonzero-exit";
  if (prediction === undefined) return "no-prediction";
  return isPrediction(prediction) ? "answered" : "invalid-prediction";
}
