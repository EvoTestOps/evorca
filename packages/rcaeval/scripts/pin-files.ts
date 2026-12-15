/**
 * `pnpm --filter @evorca/rcaeval pin-files` writes the size and SHA-256 of each
 * file of the RE2 cases in RCAEval's dataset on Hugging Face, at the revision
 * in `src/pinned.ts`, to `src/pinned-files.json`. It lists the files through
 * the Hugging Face API, whose listing holds the SHA-256 of each file in Git
 * LFS. It downloads the other files, the small `inject_time.txt` of each case,
 * to measure them, and writes nothing else to disk.
 *
 * @module
 */
import { writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { measure } from "../src/dataset/fetch.js";
import { hfBaseUrl, hfDataset, hfRevision, type FileDigest } from "../src/pinned.js";

type TreeEntry = {
  readonly type: string;
  readonly path: string;
  readonly size: number;
  readonly lfs?: { readonly oid: string; readonly size: number };
};

const outPath = fileURLToPath(new URL("../src/pinned-files.json", import.meta.url));
const re2File = /^re2(?:ob|ss|tt)_[^/]+\/[^/]+$/;

async function* listTree(): AsyncGenerator<TreeEntry> {
  let url: string | undefined =
    `https://huggingface.co/api/datasets/${hfDataset}/tree/${hfRevision}?recursive=true`;
  while (url !== undefined) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`GET ${url} answered ${response.status}`);
    yield* (await response.json()) as TreeEntry[];
    url = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get("link") ?? "")?.[1];
  }
}

async function digestOf(entry: TreeEntry): Promise<FileDigest> {
  if (entry.lfs !== undefined) return { bytes: entry.lfs.size, sha256: entry.lfs.oid };
  const response = await fetch(`${hfBaseUrl}/${entry.path}`);
  if (!response.ok || response.body === null) {
    throw new Error(`GET ${entry.path} answered ${response.status}`);
  }
  return measure(Readable.fromWeb(response.body));
}

const files: [string, FileDigest][] = [];
for await (const entry of listTree()) {
  if (entry.type !== "file" || !re2File.test(entry.path)) continue;
  const file = await digestOf(entry);
  console.log(`${file.sha256}  ${String(file.bytes).padStart(10)}  ${entry.path}`);
  files.push([entry.path, file]);
}
files.sort(([a], [b]) => (a < b ? -1 : 1));
await writeFile(outPath, `${JSON.stringify(Object.fromEntries(files), null, 2)}\n`);
const bytes = files.reduce((total, [, file]) => total + file.bytes, 0);
console.log(`Pinned ${files.length} files, ${bytes} bytes, in ${outPath}`);
