/**
 * The RCAEval scenarios, the ids of their cases, and where each case lives. A
 * scenario is one RE2 dataset under the name that `rcaeval-agent` gives it,
 * such as `re2-ob` for RE2-OB, the Online Boutique system.
 *
 * @module
 */
import { join } from "node:path";

/** The three RE2 scenarios, keyed by name, with the system that each one ran. */
export const rcaEvalScenarios = {
  "re2-ob": "Online Boutique",
  "re2-ss": "Sock Shop",
  "re2-tt": "Train Ticket",
} as const;

/** The name of one RCAEval scenario, such as `re2-ob`. */
export type RcaEvalScenario = keyof typeof rcaEvalScenarios;

/**
 * The id of one case, such as `re2-ob-1f0c9a3e`: the scenario and the first
 * eight hex digits of the SHA-256 of the case's `metrics.parquet`. The id is
 * the same on every machine, and an agent can work it out only from the
 * telemetry that it already sees, never from the answer. Create one with
 * {@link caseIdOf} or {@link isCaseId}, never with a cast.
 */
export type CaseId = string & { readonly __brand: "RcaEvalCaseId" };

/** Returns whether `value` is the id of a case of `scenario`. */
export function isCaseId(scenario: RcaEvalScenario, value: string): value is CaseId {
  return new RegExp(`^${scenario}-[0-9a-f]{8}$`).test(value);
}

/**
 * Returns the id of the case of `scenario` whose `metrics.parquet` has the
 * SHA-256 `metricsSha256`, in lowercase hex.
 *
 * @throws Error if `metricsSha256` does not start with eight lowercase hex digits.
 */
export function caseIdOf(scenario: RcaEvalScenario, metricsSha256: string): CaseId {
  const id = `${scenario}-${metricsSha256.slice(0, 8)}`;
  if (!isCaseId(scenario, id)) throw new Error(`Not a SHA-256 in lowercase hex: ${metricsSha256}`);
  return id;
}

/**
 * The directory of one case in `dataDir`, which holds one directory per
 * scenario. It holds the case's telemetry and nothing that names its answer,
 * so an agent's container can mount it read-only.
 */
export function casePath(dataDir: string, scenario: RcaEvalScenario, id: CaseId): string {
  return join(dataDir, scenario, id);
}
