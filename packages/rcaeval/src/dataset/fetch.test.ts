import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { fetchRcaEvalData, type FileProgress } from "./fetch.js";

const published: Record<string, Buffer> = {
  "re2ob_cartservice_cpu_1/metrics.parquet": Buffer.from("metrics of the cpu case"),
  "re2ob_cartservice_cpu_1/logs.parquet": Buffer.from("logs of the cpu case"),
  "re2ob_cartservice_cpu_1/inject_time.txt": Buffer.from("1705354566"),
  "re2ob_frontend_mem_2/metrics.parquet": Buffer.from("metrics of the mem case"),
  "re2ob_frontend_mem_2/inject_time.txt": Buffer.from("1705360000"),
  "re2ss_carts_cpu_1/metrics.parquet": Buffer.from("metrics of another scenario"),
  "re2ss_carts_cpu_1/inject_time.txt": Buffer.from("1705370000"),
};

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const pins = Object.fromEntries(
  Object.entries(published).map(([path, bytes]) => [
    path,
    { bytes: bytes.length, sha256: sha256(bytes) },
  ]),
);
const cpuCase = `re2-ob-${sha256(published["re2ob_cartservice_cpu_1/metrics.parquet"]!).slice(0, 8)}`;
const memCase = `re2-ob-${sha256(published["re2ob_frontend_mem_2/metrics.parquet"]!).slice(0, 8)}`;

async function serve(served: Record<string, Buffer>) {
  let requests = 0;
  const server = createServer((request, response) => {
    requests += 1;
    const body = served[(request.url ?? "").replace(/^\/data\//, "")];
    if (body === undefined) response.writeHead(404).end();
    else response.writeHead(200).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/data`, requests: () => requests };
}

async function setUp(served = published) {
  const dataDir = await mkdtemp(join(tmpdir(), "rcaeval-"));
  onTestFinished(() => rm(dataDir, { recursive: true }));
  const server = await serve(served);
  const fetchAll = async () => {
    const steps: FileProgress[] = [];
    for await (const step of fetchRcaEvalData({
      scenarios: ["re2-ob"],
      dataDir,
      baseUrl: server.baseUrl,
      files: pins,
    })) {
      steps.push(step);
    }
    return steps;
  };
  return { dataDir, fetchAll, requests: server.requests };
}

describe("fetchRcaEvalData", () => {
  it("writes each case of the scenario to a directory named by its case id", async () => {
    const { dataDir, fetchAll } = await setUp();

    const steps = await fetchAll();

    const fetched = steps.filter(({ status }) => status === "fetched").map(({ path }) => path);
    expect(fetched.sort()).toEqual(
      [
        join(dataDir, "re2-ob", cpuCase, "inject_time.txt"),
        join(dataDir, "re2-ob", cpuCase, "logs.parquet"),
        join(dataDir, "re2-ob", cpuCase, "metrics.parquet"),
        join(dataDir, "re2-ob", memCase, "inject_time.txt"),
        join(dataDir, "re2-ob", memCase, "metrics.parquet"),
      ].sort(),
    );
    expect((await readdir(join(dataDir, "re2-ob"))).sort()).toEqual([cpuCase, memCase].sort());
    expect(await readFile(join(dataDir, "re2-ob", memCase, "metrics.parquet"))).toEqual(
      published["re2ob_frontend_mem_2/metrics.parquet"],
    );
    expect(await readdir(dataDir)).toEqual(["re2-ob"]);
  });

  it("downloads nothing on a second run", async () => {
    const { fetchAll, requests } = await setUp();
    await fetchAll();
    const before = requests();

    const steps = await fetchAll();

    expect(steps.map(({ status }) => status)).toEqual(Array(5).fill("present"));
    expect(requests()).toBe(before);
  });

  it("fails before any download when a file on disk is not the published file", async () => {
    const { dataDir, fetchAll, requests } = await setUp();
    await mkdir(join(dataDir, "re2-ob", memCase), { recursive: true });
    await writeFile(join(dataDir, "re2-ob", memCase, "inject_time.txt"), "1705360001");

    await expect(fetchAll()).rejects.toThrow(
      `${join(dataDir, "re2-ob", memCase, "inject_time.txt")} is not the published file; delete it`,
    );
    expect(requests()).toBe(0);
  });

  it("keeps nothing of a download that is not the published file", async () => {
    const changed = {
      ...published,
      "re2ob_frontend_mem_2/inject_time.txt": Buffer.from("1705360001"),
    };
    const { dataDir, fetchAll } = await setUp(changed);

    await expect(fetchAll()).rejects.toThrow(
      "re2ob_frontend_mem_2/inject_time.txt: the download is not the published file",
    );
    expect(await readdir(join(dataDir, "re2-ob", memCase))).not.toContain("inject_time.txt");
    expect(
      (await readdir(join(dataDir, "re2-ob", memCase))).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);
  });

  it("fails when the server does not have a file", async () => {
    const { "re2ob_cartservice_cpu_1/logs.parquet": _, ...withoutLogs } = published;
    const { fetchAll } = await setUp(withoutLogs);

    await expect(fetchAll()).rejects.toThrow("re2ob_cartservice_cpu_1/logs.parquet: GET");
  });
});
