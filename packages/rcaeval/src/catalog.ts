/**
 * The RE2 cases that the pinned files describe, with the answer of each. The
 * Hugging Face dataset names each case's directory
 * `<suite><system>_<service>_<fault>_<repetition>`, such as
 * `re2ob_checkoutservice_cpu_1`, so the directory names are the answer key.
 * RCAEval's `case_labels` reads its answers from the same names.
 *
 * Only the dataset and scoring entries import this module.
 *
 * @module
 */
import { caseFiles, type CaseFile } from "./cases.js";
import { pinnedFiles, type FileDigest } from "./pinned.js";
import { caseIdOf, type CaseId, type RcaEvalScenario } from "./scenarios.js";

/** The RE2 faults, in the order that RCAEval reports them. */
export const faults = ["cpu", "mem", "disk", "socket", "delay", "loss"] as const;

/** One RE2 fault, such as `cpu` for a CPU stress or `loss` for packet loss. */
export type Fault = (typeof faults)[number];

/**
 * The service and fault of a case, such as `checkoutservice_cpu`. The cases of
 * a group are repetitions of the same injection, so a split that puts one in
 * each part leaks the answer from one part to the other.
 */
export type SplitGroup = `${string}_${Fault}`;

/**
 * The answer to one case: the `service` where RCAEval injected the `fault`, the
 * `repetition` of that injection from 1, and the case's split `group`.
 */
export type Answer = {
  readonly case: CaseId;
  readonly service: string;
  readonly fault: Fault;
  readonly repetition: number;
  readonly group: SplitGroup;
};

/**
 * A case with its answer, its directory in the dataset, `source`, and the
 * digest of each of its files.
 */
export type PinnedCase = Answer & {
  readonly source: string;
  readonly files: Readonly<Partial<Record<CaseFile, FileDigest>>>;
};

/**
 * Returns the cases of `scenario` in `files`, in case id order.
 *
 * @throws Error if a file of the scenario has an unknown name, a directory name
 *   is not a case's, or a case has no `metrics.parquet`.
 */
export function pinnedCases(
  scenario: RcaEvalScenario,
  files: Readonly<Record<string, FileDigest>> = pinnedFiles,
): PinnedCase[] {
  const prefix = `${scenario.replace("-", "")}_`;
  const entries = Object.entries(files).filter(([path]) => path.startsWith(prefix));
  const bySource = Map.groupBy(entries, ([path]) => path.slice(0, path.indexOf("/")));
  const cases = [...bySource].map(([source, sourceFiles]) => {
    const digests = Object.fromEntries(
      sourceFiles.map(([path, digest]) => [fileNameOf(path, source), digest]),
    );
    const metrics = digests["metrics.parquet"];
    if (metrics === undefined) throw new Error(`The case ${source} has no metrics.parquet`);
    return {
      case: caseIdOf(scenario, metrics.sha256),
      ...parseSource(source, prefix),
      source,
      files: digests,
    };
  });
  return cases.sort((a, b) => (a.case < b.case ? -1 : 1));
}

/** Returns the answer to each case of `scenario`, in case id order. */
export function answerKey(scenario: RcaEvalScenario): Answer[] {
  return pinnedCases(scenario).map(({ case: id, service, fault, repetition, group }) => ({
    case: id,
    service,
    fault,
    repetition,
    group,
  }));
}

function fileNameOf(path: string, source: string): CaseFile {
  const name = caseFiles.find((file) => path === `${source}/${file}`);
  if (name === undefined) throw new Error(`Unknown file in the RCAEval dataset: ${path}`);
  return name;
}

function parseSource(source: string, prefix: string) {
  const [, service, fault, repetition] =
    /^(.+)_([^_]+)_([1-9]\d*)$/.exec(source.slice(prefix.length)) ?? [];
  if (service === undefined || fault === undefined || !isFault(fault)) {
    throw new Error(`Not the directory of an RE2 case: ${source}`);
  }
  return { service, fault, repetition: Number(repetition), group: `${service}_${fault}` as const };
}

/** Returns whether `value` names an RE2 fault. */
export function isFault(value: unknown): value is Fault {
  return faults.some((fault) => fault === value);
}
