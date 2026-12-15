/**
 * What each tool call of a task did, read from the task's `trajectory.jsonl`,
 * for `evorca drift`: its kind in the tool mix, and whether it analysed logs,
 * through LogLead or around it.
 *
 * A bash command is read with a real shell parser, sh-syntax, which is
 * mvdan/sh compiled to WebAssembly, so pipes, lists, quotes, heredocs, `cd`,
 * and `sh -c` are read as bash reads them. The rules are those that the
 * README's "Tool mix and LogLead compliance" section states, and the tests
 * hold them to it.
 *
 * @module
 */
import { init, parse } from "sh-syntax";

/** The prefix of the LogLead tools' names in the trajectory. */
export const logLeadPrefix = "loglead_";

/**
 * The LogLead tools that never read a log line: they list, name, or close
 * sessions and mask patterns. A call to one is not a log step.
 */
export const logLeadHousekeeping: ReadonlySet<string> = new Set([
  "list_log_roots",
  "close_log_root",
  "list_mask_patterns",
  "register_mask_pattern",
  "set_folder_names",
]);

/** The scripts that the `loglead` agent gives the model to write logs as a log root. */
export const logRootScripts: ReadonlySet<string> = new Set([
  "/agent/log_root.py",
  "/agent/rcaeval_log_root.py",
]);

/**
 * How a tool call counts toward LogLead compliance. `loglead` is a LogLead
 * tool that reads logs. `bash` is a bash call that reads a log file itself.
 * `code` is a bash call whose Python code imports the LogLead library.
 * `unknown` is a bash call that runs code whose source the trajectory does not
 * hold, or that the parser cannot read. `none` reads no log.
 */
export type LogUse = "loglead" | "bash" | "code" | "unknown" | "none";

/** One tool call: its kind in the tool mix, and its {@link LogUse}. */
export type Step = { readonly kind: string; readonly logs: LogUse };

/**
 * What a benchmark's logs look like in a command or in code. `logPath` matches
 * a path to a log file of the telemetry.
 */
export type LogPaths = { readonly logPath: RegExp };

/** The tool event of a trajectory, as far as the classifier reads it. */
export type ToolEvent = {
  readonly name: string;
  readonly input: unknown;
  readonly skills?: readonly {
    readonly path: string;
    readonly sha256: string;
    readonly text?: string;
  }[];
};

const kinds = [
  "skill",
  "log-root",
  "python+duckdb",
  "python+pandas",
  "python",
  "duckdb",
  "grep",
  "awk/sed",
  "read",
  "list",
  "text",
  "write",
  "other",
] as const;

type BashKind = (typeof kinds)[number];

const programs: Readonly<Record<string, BashKind>> = {
  duckdb: "duckdb",
  ...Object.fromEntries(
    ["grep", "egrep", "fgrep", "zgrep", "rg", "ag"].map((name) => [name, "grep"]),
  ),
  ...Object.fromEntries(["awk", "gawk", "mawk", "sed"].map((name) => [name, "awk/sed"])),
  ...Object.fromEntries(
    ["cat", "head", "tail", "less", "more", "zcat", "tac", "strings", "xxd", "od"].map((name) => [
      name,
      "read",
    ]),
  ),
  ...Object.fromEntries(
    [
      "sort",
      "uniq",
      "cut",
      "tr",
      "wc",
      "jq",
      "column",
      "paste",
      "diff",
      "comm",
      "join",
      "nl",
      "fold",
    ].map((name) => [name, "text"]),
  ),
  ...Object.fromEntries(
    ["ls", "find", "du", "stat", "file", "tree", "df", "pwd", "realpath"].map((name) => [
      name,
      "list",
    ]),
  ),
  ...Object.fromEntries(
    ["tee", "mkdir", "cp", "mv", "rm", "touch", "chmod", "ln"].map((name) => [name, "write"]),
  ),
};

/** Programs that read the files that they are given, so a log path among their operands reads logs. */
const readers = new Set(
  Object.entries(programs)
    .filter(([, kind]) => ["duckdb", "grep", "awk/sed", "read", "text"].includes(kind))
    .map(([name]) => name),
);

const neutral = new Set([
  "cd",
  "export",
  "set",
  "unset",
  "true",
  "false",
  "sleep",
  "source",
  ".",
  ":",
  "wait",
  "echo",
  "printf",
]);
const wrappers = new Set(["timeout", "nice", "nohup", "env", "time", "stdbuf", "command", "exec"]);
const shells = new Set(["sh", "bash", "dash"]);
const pythons = /^python(\d+(\.\d+)?)?$/;

/**
 * The state of one task's bash session, as far as the classifier follows it:
 * the working directory, the scripts that the task wrote or that its library
 * holds, and the folders that hold logs written as a log root.
 */
export class Session {
  cwd = "/tmp";
  readonly scripts = new Map<string, string>();
  readonly logRoots = new Set<string>();
  readonly #texts = new Map<string, string>();

  constructor(readonly paths: LogPaths) {}

  /** Reads the library that a tool event lists, so the scripts in it have a known source. */
  readLibrary(event: ToolEvent): void {
    for (const file of event.skills ?? []) {
      if (file.text !== undefined) this.#texts.set(file.sha256, file.text);
      const text = this.#texts.get(file.sha256);
      const path = `/skills/${file.path}`;
      if (text === undefined) this.scripts.delete(path);
      else this.scripts.set(path, text);
    }
  }

  /** Whether `text`, a path or code, names a log file or a log root. */
  namesLogs(text: string): boolean {
    if (this.paths.logPath.test(text)) return true;
    for (const root of this.logRoots) {
      if (new RegExp(`${escape(root)}(?=$|[/\\s'"*)])`).test(text)) return true;
    }
    return false;
  }

  resolve(path: string): string {
    if (path.startsWith("/")) return normalize(path);
    if (path.startsWith("~")) return path;
    return normalize(`${this.cwd}/${path}`);
  }
}

let ready: Promise<void> | undefined;

/**
 * Classifies one tool event of the investigation, and updates `session` with
 * what the call wrote and where it left the shell.
 */
export async function classify(event: ToolEvent, session: Session): Promise<Step> {
  session.readLibrary(event);
  if (event.name.startsWith(logLeadPrefix)) {
    const tool = event.name.slice(logLeadPrefix.length);
    for (const path of pathsIn(event.input)) session.logRoots.add(normalize(path));
    return {
      kind: `loglead:${tool}`,
      logs: logLeadHousekeeping.has(tool) ? "none" : "loglead",
    };
  }
  if (event.name !== "bash") return { kind: event.name, logs: "none" };
  const command = isRecord(event.input) ? event.input.command : undefined;
  if (typeof command !== "string") return { kind: "other", logs: "none" };
  ready ??= init();
  await ready;
  const commands = await simpleCommands(command, session).catch(() => undefined);
  if (commands === undefined) return { kind: "unparsed", logs: "unknown" };
  return combine(commands);
}

type Simple = { readonly kind: BashKind | "neutral"; readonly logs: LogUse };

function combine(commands: readonly Simple[]): Step {
  const ranked = commands
    .map((command) => command.kind)
    .filter((kind): kind is BashKind => kind !== "neutral")
    .sort((a, b) => kinds.indexOf(a) - kinds.indexOf(b));
  const uses = commands.map((command) => command.logs);
  const logs: LogUse = uses.includes("code")
    ? "code"
    : uses.includes("bash")
      ? "bash"
      : uses.includes("unknown")
        ? "unknown"
        : "none";
  return { kind: ranked[0] ?? "other", logs };
}

type Node = { readonly type?: string; readonly [key: string]: unknown };

async function simpleCommands(command: string, session: Session): Promise<Simple[]> {
  const file = (await parse(command)) as unknown as Node;
  const found: Simple[] = [];
  const visit = async (node: unknown): Promise<void> => {
    if (Array.isArray(node)) {
      for (const child of node) await visit(child);
      return;
    }
    if (!isRecord(node)) return;
    if (node.type === "Stmt" && isRecord(node.cmd) && node.cmd.type === "CallExpr") {
      const redirects = Array.isArray(node.redirs) ? node.redirs.filter(isRecord) : [];
      found.push(...(await simple(node.cmd, redirects, session)));
      for (const redirect of redirects) await visit(redirect.word);
      await visit(node.cmd.args);
      return;
    }
    for (const value of Object.values(node)) await visit(value);
  };
  await visit(file);
  return found;
}

async function simple(call: Node, redirects: readonly Node[], session: Session): Promise<Simple[]> {
  const words = (Array.isArray(call.args) ? call.args : []).map(wordText);
  while (words.length > 0 && wrappers.has(basename(words[0] ?? ""))) {
    const wrapper = basename(words.shift() ?? "");
    while (words.length > 0 && (words[0]?.startsWith("-") || /=/.test(words[0] ?? ""))) {
      words.shift();
    }
    if (wrapper === "timeout" && /^\d/.test(words[0] ?? "")) words.shift();
  }
  const [program = "", ...args] = words;
  const name = basename(program);
  const heredoc = redirects.map((redirect) => redirect.hdoc).find(isRecord);
  const body = heredoc === undefined ? undefined : wordText(heredoc);
  const writes = redirects
    .filter((redirect) => [63, 64, 74, 76].includes(Number(redirect.op)))
    .map((redirect) => session.resolve(wordText(redirect.word)));
  const reads = redirects
    .filter((redirect) => Number(redirect.op) === 65)
    .map((redirect) => session.resolve(wordText(redirect.word)));
  const namesLogs = (texts: readonly string[]) =>
    texts.some(
      (text) =>
        session.namesLogs(text) ||
        (!text.startsWith("-") && session.namesLogs(session.resolve(text))),
    );

  if (name === "cd") {
    const target = args[0];
    if (target !== undefined && !target.includes("$")) session.cwd = session.resolve(target);
    return [{ kind: "neutral", logs: "none" }];
  }
  if (body !== undefined && writes.length > 0 && (name === "cat" || name === "tee")) {
    for (const path of writes) session.scripts.set(path, body);
    return [{ kind: "write", logs: "none" }];
  }
  if (shells.has(name)) {
    const inline = args[args.indexOf("-c") + 1];
    if (args.includes("-c") && inline !== undefined) return simpleCommands(inline, session);
    const script = args.find((arg) => !arg.startsWith("-"));
    if (script === undefined && body !== undefined) return simpleCommands(body, session);
    if (script === undefined) return [{ kind: "other", logs: "none" }];
    return [runScript("other", session.resolve(script), args, session, namesLogs)];
  }
  if (pythons.test(name)) {
    const inline = args[args.indexOf("-c") + 1];
    const code = args.includes("-c")
      ? inline
      : args[0] === "-" || args.length === 0
        ? body
        : undefined;
    if (code !== undefined) return [runCode(code, [...args, ...reads], session, namesLogs)];
    const script = args.find((arg) => !arg.startsWith("-"));
    if (script === undefined) return [{ kind: "python", logs: "none" }];
    const path = session.resolve(script);
    if (logRootScripts.has(path)) {
      const out = args[args.indexOf("--out") + 1];
      if (args.includes("--out") && out !== undefined) session.logRoots.add(session.resolve(out));
      return [{ kind: "log-root", logs: "none" }];
    }
    return [runScript("python", path, args.slice(args.indexOf(script) + 1), session, namesLogs)];
  }
  if (program.startsWith("/skills/") || session.resolve(program).startsWith("/skills/")) {
    return [runScript("other", session.resolve(program), args, session, namesLogs)];
  }
  const kind = programs[name] ?? (neutral.has(name) ? "neutral" : "other");
  if (kind === "read" && args.every((arg) => arg.startsWith("-")) && reads.length === 0) {
    return [{ kind: "text", logs: "none" }];
  }
  if (readers.has(name) && namesLogs([...args, ...reads])) return [{ kind, logs: "bash" }];
  return [{ kind: kind === "neutral" && writes.length > 0 ? "write" : kind, logs: "none" }];
}

function runCode(
  code: string,
  args: readonly string[],
  session: Session,
  namesLogs: (texts: readonly string[]) => boolean,
): Simple {
  const kind: BashKind = /\bimport\s+duckdb|\bfrom\s+duckdb\b/.test(code)
    ? "python+duckdb"
    : /\bimport\s+pandas|\bfrom\s+pandas\b/.test(code)
      ? "python+pandas"
      : "python";
  if (/\bimport\s+loglead|\bfrom\s+loglead\b/.test(code)) return { kind, logs: "code" };
  return { kind, logs: session.namesLogs(code) || namesLogs(args) ? "bash" : "none" };
}

function runScript(
  kind: BashKind,
  path: string,
  args: readonly string[],
  session: Session,
  namesLogs: (texts: readonly string[]) => boolean,
): Simple {
  const source = session.scripts.get(path);
  const skill = path.startsWith("/skills/");
  if (source === undefined) {
    return { kind: skill ? "skill" : kind, logs: namesLogs(args) ? "bash" : "unknown" };
  }
  const read = runCode(source, args, session, namesLogs);
  return { kind: skill ? "skill" : kind === "python" ? read.kind : kind, logs: read.logs };
}

function wordText(word: unknown): string {
  if (!isRecord(word)) return "";
  const parts = Array.isArray(word.parts) ? word.parts : [];
  return parts
    .map((part: unknown): string => {
      if (!isRecord(part)) return "";
      switch (part.type) {
        case "Lit":
        case "SglQuoted":
          return typeof part.value === "string" ? part.value : "";
        case "DblQuoted":
          return wordText(part);
        case "ParamExp":
          return isRecord(part.param) ? `$${String(part.param.value)}` : "$";
        default:
          return "$(...)";
      }
    })
    .join("");
}

/** The arguments of the LogLead tools that name a log root, or a folder or a file of logs. */
const logLeadPaths = ["path", "out_dir"];

function pathsIn(input: unknown): string[] {
  if (!isRecord(input)) return [];
  return logLeadPaths
    .map((key) => input[key])
    .filter((value): value is string => typeof value === "string" && value.startsWith("/"));
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function normalize(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isRecord(value: unknown): value is Node {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
