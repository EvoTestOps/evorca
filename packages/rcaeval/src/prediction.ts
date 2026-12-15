/**
 * Parses an agent's answer to one case and writes the predictions file that
 * RCAEval's evaluator scores. An agent answers `{"ranking": ["cartservice",
 * ...]}`, the most likely root cause first. The predictions file holds one JSON
 * line per case, `{"case_id": "re2-ob-1f0c9a3e", "ranks": ["cartservice", ...]}`,
 * as `rcaeval-agent evaluate` reads it.
 *
 * @module
 */
import type { CaseId } from "./scenarios.js";

/** An agent's ranking of the root cause, the most likely first. */
export type Prediction = {
  readonly ranking: readonly string[];
};

/**
 * Parses the text of an agent's `prediction.json`. Returns undefined unless
 * `raw` is a JSON object whose only key is `ranking` and whose `ranking` is an
 * array of strings.
 */
export function parsePrediction(raw: string): Prediction | undefined {
  const value = parseJson(raw);
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { ranking, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || !Array.isArray(ranking)) return undefined;
  if (!ranking.every((name) => typeof name === "string")) return undefined;
  return { ranking };
}

/**
 * Writes the predictions file for one scenario, with one line for each entry
 * of `predictions`. A case without an entry gets no line, and the evaluator
 * scores it as a miss.
 */
export function writePredictions(predictions: ReadonlyMap<CaseId, Prediction>): string {
  return [...predictions]
    .map(([id, { ranking }]) => `${JSON.stringify({ case_id: id, ranks: ranking })}\n`)
    .join("");
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
