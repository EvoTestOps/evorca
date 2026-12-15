/**
 * The skill library: the folder of scripts that the agent writes on one task
 * and finds again on the next. The runner mounts the same folder at `/skills`
 * for every task of a scenario in a run.
 *
 * The agent reads the library twice per task, before the investigation and
 * after the reflection, so the summary shows which files a task added,
 * changed, or removed. It also reads it after each command that names its
 * folder, so the trajectory shows the source of each skill that ran.
 *
 * @module
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

/** One file of the library: its path in the library, its size, and its SHA-256. */
export type SkillFile = {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
};

/**
 * The library at one moment: its files by path, and the text of its
 * `README.md` and of its `LESSONS.md`, if any.
 */
export type Library = {
  readonly files: readonly SkillFile[];
  readonly readme: string | undefined;
  readonly lessons: string | undefined;
};

/** The library's index, which the agent keeps and the first message shows. */
export const readmeName = "README.md";

/**
 * The library's lessons: what the agent has learned about diagnosing the
 * system, which the first message shows in full up to its limit.
 */
export const lessonsName = "LESSONS.md";

/** Reads the library in `dir`. A folder that does not exist is an empty library. */
export async function readLibrary(dir: string): Promise<Library> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  const paths = entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
  const files: SkillFile[] = [];
  let readme: string | undefined;
  let lessons: string | undefined;
  for (const path of paths) {
    const contents = await readFile(join(dir, path));
    files.push({
      path,
      bytes: contents.length,
      sha256: createHash("sha256").update(contents).digest("hex"),
    });
    if (path === readmeName) readme = contents.toString("utf8");
    if (path === lessonsName) lessons = contents.toString("utf8");
  }
  return { files, readme, lessons };
}

/** How a task changed the library: the paths it added, changed, and removed. */
export type LibraryChange = {
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
};

/** Returns what differs between the library `before` a task and `after` it. */
export function libraryChange(before: Library, after: Library): LibraryChange {
  const old = new Map(before.files.map((file) => [file.path, file.sha256]));
  const current = new Map(after.files.map((file) => [file.path, file.sha256]));
  return {
    added: after.files.filter((file) => !old.has(file.path)).map((file) => file.path),
    changed: after.files
      .filter((file) => old.has(file.path) && old.get(file.path) !== file.sha256)
      .map((file) => file.path),
    removed: before.files.filter((file) => !current.has(file.path)).map((file) => file.path),
  };
}

const readmeChars = 8_000;
const lessonsChars = 6_000;

/**
 * Describes the library for the first message of a task: its lessons up to
 * 6,000 characters, its files, and its `README.md` up to 8,000 characters.
 * `dir` is the library's path as the model sees it.
 */
export function describeLibrary(library: Library, dir: string): string {
  if (library.files.length === 0) {
    return `Your skill library in \`${dir}/\` is empty. This is the first issue of this system that you work on.`;
  }
  const cut = (text: string, chars: number) =>
    text.length > chars ? `${text.slice(0, chars)}\n[cut after ${chars} characters]` : text;
  const list = library.files
    .map((file) => `- ${dir}/${file.path} (${file.bytes} bytes)`)
    .join("\n");
  const lessons =
    library.lessons === undefined
      ? []
      : [
          `Your lessons from earlier issues, ${lessonsName}:\n\n${cut(library.lessons, lessonsChars)}`,
        ];
  const readme =
    library.readme === undefined
      ? `It has no ${readmeName}.`
      : `Its ${readmeName}:\n\n${cut(library.readme, readmeChars)}`;
  return [
    ...lessons,
    `Your skill library in \`${dir}/\` holds these files:\n\n${list}`,
    readme,
  ].join("\n\n");
}

/**
 * One file of the library as a tool event records it. `text` is the file's
 * contents, if it is UTF-8 text of at most 64 KiB that the task has not
 * recorded before.
 */
export type SkillSource = SkillFile & { readonly text?: string };

const sourceBytes = 64 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Reads the library in `dir` at once, for the tool event of a command that
 * names it, so the trajectory shows what a skill script held when it ran.
 * `recorded` holds the SHA-256 of each text that the task has recorded, and
 * the function adds the ones that it returns.
 */
export function readSources(dir: string, recorded: Set<string>): SkillSource[] {
  const entries = (() => {
    try {
      return readdirSync(dir, { recursive: true, withFileTypes: true });
    } catch {
      return [];
    }
  })();
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort()
    .map((path) => {
      const contents = readFileSync(join(dir, path));
      const sha256 = createHash("sha256").update(contents).digest("hex");
      const file = { path, bytes: contents.length, sha256 };
      if (recorded.has(sha256) || contents.length > sourceBytes) return file;
      try {
        const source = { ...file, text: utf8.decode(contents) };
        recorded.add(sha256);
        return source;
      } catch {
        return file;
      }
    });
}
