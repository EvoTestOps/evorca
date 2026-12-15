/**
 * Reads what an agent may learn about one case from the case's directory: the
 * time of the fault injection, the telemetry files, and the candidates, which
 * RCAEval reads from the header of the metrics. The rules for the candidates
 * follow `candidate_indicators` in RCAEval's `RCAEval/agent/export.py` and
 * `to_service` in `RCAEval/benchmark/scoring.py`.
 *
 * @module
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { asyncBufferFromFile, parquetMetadataAsync } from "hyparquet";

/**
 * The telemetry files that a case can hold, in name order. Every case has
 * `metrics.parquet`. The Sock Shop cases have no traces, and one Train Ticket
 * case has no logs.
 */
export const telemetryFiles = ["logs.parquet", "metrics.parquet", "traces.parquet"] as const;

/** The name of one telemetry file, such as `metrics.parquet`. */
export type TelemetryFile = (typeof telemetryFiles)[number];

/** Every file that a case directory holds: the telemetry and `inject_time.txt`. */
export const caseFiles = [...telemetryFiles, "inject_time.txt"] as const;

/** The name of one file in a case directory. */
export type CaseFile = (typeof caseFiles)[number];

/**
 * What a case directory tells an agent. `injectTime` is when the fault started,
 * in Unix seconds. `indicators` are the metric columns that an answer can name,
 * and `services` are the services that they belong to.
 */
export type CaseView = {
  readonly injectTime: number;
  readonly telemetry: readonly TelemetryFile[];
  readonly indicators: readonly string[];
  readonly services: readonly string[];
};

/**
 * Reads the case in directory `dir`.
 *
 * @throws Error if `inject_time.txt` or `metrics.parquet` cannot be read, or if
 *   `inject_time.txt` does not start with a whole number of seconds.
 */
export async function readCase(dir: string): Promise<CaseView> {
  const [injectTime, names, columns] = await Promise.all([
    readFile(join(dir, "inject_time.txt"), "utf8").then((text) => parseInjectTime(text, dir)),
    readdir(dir),
    metricColumns(join(dir, "metrics.parquet")),
  ]);
  const indicators = candidateIndicators(columns);
  return {
    injectTime,
    telemetry: telemetryFiles.filter((file) => names.includes(file)),
    indicators,
    services: [...new Set(indicators.map(serviceOf))].sort(),
  };
}

/**
 * The metric columns that an answer can name, from the header of the metrics:
 * no time columns, no median latency, and `<service>_latency-90` renamed to
 * `<service>_latency`.
 */
export function candidateIndicators(columns: readonly string[]): string[] {
  const indicators = columns
    .filter((column) => column !== "time" && column !== "time.1")
    .filter((column) => !column.endsWith("_latency-50"))
    .map((column) => (column.endsWith("_latency-90") ? column.slice(0, -"-90".length) : column));
  return [...new Set(indicators)];
}

/**
 * The service of a ranked name, `<service>` or `<service>_<indicator>`, with a
 * database container such as `carts-db` folded into its service.
 */
export function serviceOf(name: string): string {
  return (name.split("_")[0] ?? name).replaceAll("-db", "");
}

function parseInjectTime(text: string, dir: string): number {
  const first = text.split("\n")[0]?.trim() ?? "";
  if (!/^\d+$/.test(first)) {
    throw new Error(`${join(dir, "inject_time.txt")} does not hold a time in Unix seconds`);
  }
  return Number(first);
}

async function metricColumns(path: string): Promise<string[]> {
  const { schema } = await parquetMetadataAsync(await asyncBufferFromFile(path));
  return schema.slice(1).map((element) => element.name);
}
