import { describe, expect, it } from "vitest";
import { noUsage } from "./models.js";
import {
  bestCandidate,
  cacheReadShare,
  libraryHash,
  libraryProblems,
  metricCallsSpent,
  reusable,
  type EvaluationRecord,
  type ItemResult,
  type OptimizationRecord,
} from "./optimization.js";

function result(row: number, score: number): ItemResult {
  return { scenario: "s", row, outcome: "answered", metrics: { score }, costUsd: 0.1, runId: "r" };
}

function search(
  candidate: number,
  results: ItemResult[] | null,
  rows?: number[],
): EvaluationRecord {
  return {
    candidate,
    purpose: "search",
    repeat: null,
    items: (rows ?? results?.map((r) => r.row) ?? []).map((row) => ({ scenario: "s", row })),
    runId: "r",
    results,
    usage: noUsage,
    reusedFrom: null,
  };
}

const split: OptimizationRecord["split"] = { s: { train: [0, 1], validation: [2, 3], test: [4] } };
const candidates = [0, 1, 2].map((id) => ({
  id,
  hash: String(id),
  library: "",
  parents: [],
  proposal: null,
  files: {},
}));

describe("reusable", () => {
  it("finds a candidate's results from its search evaluations, and lists each missing task once", () => {
    const record = {
      evaluations: [search(0, [result(0, 1)]), search(1, [result(1, 0)]), search(0, null, [1])],
    };
    const items = [0, 1, 1].map((row) => ({ scenario: "s", row }));

    const { found, missing } = reusable(record, 0, items);

    expect([...found.keys()]).toEqual(["s:0"]);
    expect(missing).toEqual([{ scenario: "s", row: 1 }]);
  });
});

describe("bestCandidate", () => {
  it("takes the highest validation mean, the seed included, and the lower ID on a tie", () => {
    const evaluations = [
      search(0, [result(2, 1), result(3, 0)]),
      search(1, [result(2, 0), result(3, 1)]),
      search(2, [result(2, 1)]),
    ];

    expect(bestCandidate({ candidates, evaluations, split, metric: "score" })).toBe(0);
  });

  it("skips a candidate without a result on every validation task", () => {
    const evaluations = [search(0, [result(2, 0), result(3, 0)]), search(1, [result(2, 1)])];

    expect(bestCandidate({ candidates, evaluations, split, metric: "score" })).toBe(0);
    expect(bestCandidate({ candidates, evaluations: [], split, metric: "score" })).toBeNull();
  });
});

describe("metricCallsSpent", () => {
  it("counts the tasks of each search evaluation that started", () => {
    const test: EvaluationRecord = { ...search(0, null, [4]), purpose: "test", repeat: 1 };
    const evaluations = [search(0, null, [0, 1]), { ...search(1, null, [2]), runId: null }, test];

    expect(metricCallsSpent({ evaluations })).toBe(2);
  });
});

describe("cacheReadShare", () => {
  it("divides the cache reads by all input tokens", () => {
    const usage = {
      ...noUsage,
      inputTokens: 10,
      cacheCreation5mInputTokens: 20,
      cacheCreation1hInputTokens: 10,
      cacheReadInputTokens: 60,
    };

    expect(cacheReadShare(usage)).toBe(0.6);
    expect(cacheReadShare(noUsage)).toBe(0);
  });
});

describe("libraries", () => {
  it("hash the same files the same way in any order", () => {
    expect(libraryHash({ a: "1", b: "2" })).toBe(libraryHash({ b: "2", a: "1" }));
    expect(libraryHash({ a: "12" })).not.toBe(libraryHash({ a: "1", "2": "" }));
  });

  it("must have files with plain relative paths", () => {
    expect(libraryProblems({ "LESSONS.md": "x", "scripts/scan.py": "y" })).toEqual([]);
    expect(libraryProblems({})).toEqual(["The library has no files."]);
    expect(libraryProblems({ "../x": "", ".hidden": "" })).toEqual([
      "../x is not a relative path of visible names.",
      ".hidden is not a relative path of visible names.",
    ]);
  });
});
