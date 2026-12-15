/**
 * Downloads the RE2 cases of RCAEval scenarios from RCAEval's dataset on Hugging
 * Face, at the pinned revision, into the directories that an agent mounts. The
 * dataset names each case's directory after the case's answer, so each case
 * lands under its case id instead, and only the scoring entry can tell which
 * case is which. Each file streams through SHA-256 to disk. A file already on
 * disk that matches stays, so a second run downloads nothing.
 *
 * @module
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pinnedCases } from "../catalog.js";
import { hfBaseUrl, pinnedFiles, type FileDigest } from "../pinned.js";
import { casePath, type RcaEvalScenario } from "../scenarios.js";
import { removeOnDispose } from "../temp.js";

/**
 * One step of fetchRcaEvalData for the file at `path`: the file is `present`,
 * or fetchRcaEvalData starts `fetching` it, or it has `fetched` it. `bytes` and
 * `sha256` are the pinned values, which a present or fetched file matches.
 */
export type FileProgress = FileDigest & {
  readonly status: "present" | "fetching" | "fetched";
  readonly path: string;
};

type Target = FileDigest & {
  readonly entry: string;
  readonly url: string;
  readonly path: string;
};

/**
 * Makes sure that each pinned file of `scenarios` exists in `dataDir` and
 * matches its size and SHA-256, and yields the progress of each file. The file
 * `re2ob_checkoutservice_cpu_1/metrics.parquet` in the dataset lands at
 * `<dataDir>/re2-ob/<case>/metrics.parquet`, where `<case>` is its case's id.
 *
 * It renames a download into place only once it matches, so a failed or
 * interrupted run never leaves a wrong file under the final name.
 *
 * @param baseUrl - The URL that each file's path in the dataset follows.
 * @param files - The pinned files by their path in the dataset.
 * @throws Error if a file on disk does not match, or the missing files do not
 *   fit, before any download, or if a download fails or does not match.
 */
export async function* fetchRcaEvalData({
  scenarios,
  dataDir,
  baseUrl = hfBaseUrl,
  files = pinnedFiles,
}: {
  readonly scenarios: readonly RcaEvalScenario[];
  readonly dataDir: string;
  readonly baseUrl?: string;
  readonly files?: Readonly<Record<string, FileDigest>>;
}): AsyncGenerator<FileProgress, void, undefined> {
  const missing: Target[] = [];
  for (const scenario of new Set(scenarios)) {
    for (const target of targetsOf(scenario, dataDir, baseUrl, files)) {
      const local = await measureFile(target.path);
      if (local === undefined) {
        missing.push(target);
      } else {
        verify(target, local, `${target.path} is not the published file; delete it`);
        yield progress("present", target);
      }
    }
  }
  await ensureSpace(
    dataDir,
    missing.reduce((bytes, target) => bytes + target.bytes, 0),
  );
  for (const target of missing) {
    yield progress("fetching", target);
    await download(target);
    yield progress("fetched", target);
  }
}

/** Returns the size and SHA-256 of the bytes in `chunks`. */
export async function measure(chunks: AsyncIterable<Buffer>): Promise<FileDigest> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of chunks) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest("hex") };
}

function targetsOf(
  scenario: RcaEvalScenario,
  dataDir: string,
  baseUrl: string,
  files: Readonly<Record<string, FileDigest>>,
): Target[] {
  return pinnedCases(scenario, files).flatMap((pinned) =>
    Object.entries(pinned.files).map(([name, digest]) => ({
      ...digest,
      entry: `${pinned.source}/${name}`,
      url: `${baseUrl}/${pinned.source}/${name}`,
      path: join(casePath(dataDir, scenario, pinned.case), name),
    })),
  );
}

function progress(status: FileProgress["status"], { path, bytes, sha256 }: Target): FileProgress {
  return { status, path, bytes, sha256 };
}

async function measureFile(path: string): Promise<FileDigest | undefined> {
  try {
    return await measure(createReadStream(path));
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function ensureSpace(dataDir: string, bytes: number): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  const { bavail, bsize } = await statfs(dataDir);
  const free = bavail * bsize;
  if (bytes > free) {
    throw new Error(
      `The missing files need ${gb(bytes)} GB, but ${dataDir} has ${gb(free)} GB free`,
    );
  }
}

function gb(bytes: number): string {
  return (bytes / 1e9).toFixed(2);
}

async function download(target: Target): Promise<void> {
  const response = await fetch(target.url);
  if (!response.ok || response.body === null) {
    throw new Error(`${target.entry}: GET ${target.url} answered ${response.status}`);
  }
  await mkdir(dirname(target.path), { recursive: true });
  await using temp = removeOnDispose(`${target.path}.tmp`);
  const hash = createHash("sha256");
  let bytes = 0;
  await pipeline(
    Readable.fromWeb(response.body),
    async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        hash.update(chunk);
        bytes += chunk.length;
        yield chunk;
      }
    },
    createWriteStream(temp.path),
  );
  verify(target, { bytes, sha256: hash.digest("hex") }, "the download is not the published file");
  await rename(temp.path, target.path);
}

function verify(target: Target, actual: FileDigest, problem: string): void {
  if (actual.bytes !== target.bytes || actual.sha256 !== target.sha256) {
    const found = `${actual.bytes} bytes, sha256 ${actual.sha256}`;
    const expected = `${target.bytes} bytes, sha256 ${target.sha256}`;
    throw new Error(`${target.entry}: ${problem} (${found}; expected ${expected})`);
  }
}
