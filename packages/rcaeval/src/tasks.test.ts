import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parquetWriteBuffer } from "hyparquet-writer";
import { describe, expect, it, onTestFinished } from "vitest";
import { readTasks } from "./tasks.js";

const header = [
  "time",
  "cartservice_cpu",
  "cartservice_mem",
  "cartservice_latency-50",
  "cartservice_latency-90",
  "checkoutservice_cpu",
  "checkoutservice_latency-90",
  "redis-db_cpu",
  "time.1",
];

async function writeCase(dir: string, files: Record<string, string | ArrayBuffer>) {
  await mkdir(dir, { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    await writeFile(
      join(dir, name),
      typeof contents === "string" ? contents : Buffer.from(contents),
    );
  }
}

function metrics(columns: readonly string[]): ArrayBuffer {
  return parquetWriteBuffer({
    columnData: columns.map((name) => ({ name, data: [1, 2], type: "DOUBLE" })),
  });
}

describe("readTasks", () => {
  it("returns one task per case directory, in case id order, with the candidate services", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "rcaeval-"));
    onTestFinished(() => rm(dataDir, { recursive: true }));
    const scenarioDir = join(dataDir, "re2-ob");
    await writeCase(join(scenarioDir, "re2-ob-0000000b"), {
      "inject_time.txt": "1705354566",
      "metrics.parquet": metrics(["time", "frontend_cpu"]),
    });
    await writeCase(join(scenarioDir, "re2-ob-0000000a"), {
      "inject_time.txt": "1005\n",
      "metrics.parquet": metrics(header),
      "logs.parquet": "",
      "traces.parquet": "",
    });
    await writeCase(join(scenarioDir, "notes"), {});
    await writeFile(join(scenarioDir, ".DS_Store"), "finder");

    expect(await readTasks("re2-ob", dataDir)).toEqual([
      {
        benchmark: "rcaeval",
        scenario: "re2-ob",
        case: "re2-ob-0000000a",
        instruction:
          "Case re2-ob-0000000a: a fault was injected into one service of the Online Boutique system at 1005 (Unix seconds). " +
          "The standard window is 405 to 1605. " +
          "Available telemetry: logs.parquet, metrics.parquet, traces.parquet. " +
          "Rank 5 to 10 candidate services, most likely root cause first.",
        candidates: { services: ["cartservice", "checkoutservice", "redis"] },
      },
      {
        benchmark: "rcaeval",
        scenario: "re2-ob",
        case: "re2-ob-0000000b",
        instruction:
          "Case re2-ob-0000000b: a fault was injected into one service of the Online Boutique system at 1705354566 (Unix seconds). " +
          "The standard window is 1705353966 to 1705355166. " +
          "Available telemetry: metrics.parquet. " +
          "Rank 5 to 10 candidate services, most likely root cause first.",
        candidates: { services: ["frontend"] },
      },
    ]);
  });

  it.each(["", "soon\n", "-5"])("rejects the inject time %j", async (injectTime) => {
    const dataDir = await mkdtemp(join(tmpdir(), "rcaeval-"));
    onTestFinished(() => rm(dataDir, { recursive: true }));
    const caseDir = join(dataDir, "re2-ss", "re2-ss-0000000a");
    await writeCase(caseDir, {
      "inject_time.txt": injectTime,
      "metrics.parquet": metrics(["time", "carts_cpu"]),
    });

    await expect(readTasks("re2-ss", dataDir)).rejects.toThrow(join(caseDir, "inject_time.txt"));
  });
});
