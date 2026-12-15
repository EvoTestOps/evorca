import { describe, expect, it } from "vitest";
import type { Answer } from "../catalog.js";
import type { CaseView } from "../cases.js";
import type { CaseId } from "../scenarios.js";
import { officialAnswer, scoreWithOfficialEvaluator } from "./evaluator.js";

const view: CaseView = {
  injectTime: 1705354566,
  telemetry: ["metrics.parquet"],
  indicators: ["cartservice_cpu", "cartservice_diskio", "frontend_latency", "redis-db_cpu"],
  services: ["cartservice", "frontend", "redis"],
};

function answer(service: string, fault: Answer["fault"]): Answer {
  return {
    case: "re2-ob-0000000a" as CaseId,
    service,
    fault,
    repetition: 2,
    group: `${service}_${fault}`,
  };
}

describe("officialAnswer", () => {
  it("writes the line that rcaeval-agent export writes for the case", () => {
    expect(officialAnswer("re2-ob", answer("cartservice", "disk"), view)).toEqual({
      case_id: "re2-ob-0000000a",
      dataset: "re2-ob",
      source: "cartservice_disk/2",
      service: "cartservice",
      fault: "disk",
      indicator: "diskio",
      answer_in_candidates: true,
      indicator_in_candidates: true,
      n_candidate_services: 3,
      n_candidate_indicators: 4,
    });
  });

  it("scores delay against latency, which the metrics may lack", () => {
    expect(officialAnswer("re2-ob", answer("cartservice", "delay"), view)).toMatchObject({
      indicator: "latency",
      answer_in_candidates: true,
      indicator_in_candidates: false,
    });
  });

  it("notes a root cause service that the candidates leave out", () => {
    expect(officialAnswer("re2-ob", answer("emailservice", "cpu"), view)).toMatchObject({
      answer_in_candidates: false,
      indicator_in_candidates: false,
    });
  });
});

describe("scoreWithOfficialEvaluator", () => {
  it("refuses a case that the scenario does not have", async () => {
    const score = scoreWithOfficialEvaluator({
      predictionsPath: "predictions.jsonl",
      scenario: "re2-ob",
      dataDir: "data",
      cacheDir: ".cache",
      cases: ["re2-ob-00000000" as CaseId],
    });

    await expect(score).rejects.toThrow("re2-ob has no case re2-ob-00000000");
  });
});
