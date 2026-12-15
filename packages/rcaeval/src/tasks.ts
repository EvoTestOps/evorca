/**
 * Reads the RCAEval tasks of a scenario from its case directories, one task per
 * case. A task holds what `rcaeval-agent export` gives an agent in `task.json`:
 * the inject time and the standard window, the telemetry files, and the
 * candidate services. It holds nothing from the answer key.
 *
 * @module
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readCase, type CaseView } from "./cases.js";
import { isCaseId, rcaEvalScenarios, type CaseId, type RcaEvalScenario } from "./scenarios.js";

// RCAEval's methods see the 10 minutes on each side of the inject time.
const halfWindowSeconds = 600;

/** The services that an answer can name, in name order. */
export type Candidates = {
  readonly services: readonly string[];
};

/**
 * One RCAEval task, which an agent reads as `/task.json`. `case` is the id of
 * the case. `instruction` tells the agent the system, the inject time, the
 * standard window, and the telemetry files.
 */
export type RcaEvalTask = {
  readonly benchmark: "rcaeval";
  readonly scenario: RcaEvalScenario;
  readonly case: CaseId;
  readonly instruction: string;
  readonly candidates: Candidates;
};

/**
 * Reads one task for each case directory in `<dataDir>/<scenario>/`, in case id
 * order. It skips any entry whose name is not a case id of the scenario.
 *
 * @throws Error if the scenario's directory or a case's `inject_time.txt` or
 *   `metrics.parquet` cannot be read.
 */
export async function readTasks(
  scenario: RcaEvalScenario,
  dataDir: string,
): Promise<RcaEvalTask[]> {
  const dir = join(dataDir, scenario);
  const ids = (await readdir(dir)).filter((name) => isCaseId(scenario, name)).sort();
  return Promise.all(
    ids.map(async (id) => {
      const view = await readCase(join(dir, id));
      return {
        benchmark: "rcaeval",
        scenario,
        case: id,
        instruction: instructionFor(id, rcaEvalScenarios[scenario], view),
        candidates: { services: view.services },
      } as const;
    }),
  );
}

function instructionFor(id: CaseId, system: string, { injectTime, telemetry }: CaseView): string {
  return [
    `Case ${id}: a fault was injected into one service of the ${system} system at ${injectTime} (Unix seconds).`,
    `The standard window is ${injectTime - halfWindowSeconds} to ${injectTime + halfWindowSeconds}.`,
    `Available telemetry: ${telemetry.join(", ")}.`,
    "Rank 5 to 10 candidate services, most likely root cause first.",
  ].join(" ");
}
