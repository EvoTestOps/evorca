import { describe, expect, it } from "vitest";
import { parsePrediction, writePredictions } from "./prediction.js";
import type { CaseId } from "./scenarios.js";

describe("parsePrediction", () => {
  it("returns the ranking in order", () => {
    expect(parsePrediction('{"ranking": ["cartservice", "redis", "frontend"]}')).toEqual({
      ranking: ["cartservice", "redis", "frontend"],
    });
  });

  it("accepts an empty ranking", () => {
    expect(parsePrediction('{"ranking": []}')).toEqual({ ranking: [] });
  });

  it.each([
    ["text that is not JSON", "cartservice"],
    ["an array", '["cartservice"]'],
    ["null", "null"],
    ["an object without a ranking", "{}"],
    ["a ranking that is a string", '{"ranking": "cartservice"}'],
    ["a ranking with a number", '{"ranking": ["cartservice", 3]}'],
    ["a key besides ranking", '{"ranking": ["cartservice"], "reasoning": "cpu"}'],
    ["the evaluator's own format", '{"case_id": "re2-ob-0000000a", "ranks": ["cartservice"]}'],
  ])("rejects %s", (_, raw) => {
    expect(parsePrediction(raw)).toBeUndefined();
  });
});

describe("writePredictions", () => {
  it("writes one line per case in the evaluator's format", () => {
    const predictions = new Map([
      ["re2-ob-0000000a" as CaseId, { ranking: ["cartservice", "redis"] }],
      ["re2-ob-0000000b" as CaseId, { ranking: [] }],
    ]);

    expect(writePredictions(predictions)).toBe(
      '{"case_id":"re2-ob-0000000a","ranks":["cartservice","redis"]}\n' +
        '{"case_id":"re2-ob-0000000b","ranks":[]}\n',
    );
  });

  it("writes nothing without predictions", () => {
    expect(writePredictions(new Map())).toBe("");
  });
});
