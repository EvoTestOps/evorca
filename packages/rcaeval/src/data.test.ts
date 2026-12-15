import { existsSync } from "node:fs";
import { lstat, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { asyncBufferFromFile, parquetMetadataAsync } from "hyparquet";
import { describe, expect, it, onTestFinished } from "vitest";
import { answerKey } from "./catalog.js";
import { caseFiles } from "./cases.js";
import { writePredictions, type Prediction } from "./prediction.js";
import { casePath, type CaseId } from "./scenarios.js";
import { scoreWithOfficialEvaluator } from "./scoring/evaluator.js";
import { readTasks } from "./tasks.js";

const dataDir = fileURLToPath(new URL("../../../data/benchmarks/rcaeval/", import.meta.url));
const cacheDir = fileURLToPath(new URL("../../../.cache/", import.meta.url));

describe.skipIf(!existsSync(join(dataDir, "re2-ob")))("the re2-ob data", () => {
  const answers = answerKey("re2-ob");

  it("has one task per case, and no task names its answer", async () => {
    const tasks = await readTasks("re2-ob", dataDir);

    expect(tasks.map((task) => task.case)).toEqual(answers.map((answer) => answer.case));
    for (const [i, task] of tasks.entries()) {
      const { service, fault } = answers[i]!;
      expect(Object.keys(task).sort()).toEqual([
        "benchmark",
        "candidates",
        "case",
        "instruction",
        "scenario",
      ]);
      expect(task.instruction).not.toMatch(new RegExp(`${service}|${fault}`, "i"));
      expect(task.candidates.services).toContain(service);
    }
  });

  it("gives each case a directory of plain files whose names and metadata leave out the answer", async () => {
    for (const { case: id, service, fault, repetition } of answers) {
      const dir = casePath(dataDir, "re2-ob", id);
      const source = `re2ob_${service}_${fault}_${repetition}`;
      expect((await lstat(dir)).isDirectory()).toBe(true);
      expect(id).not.toMatch(new RegExp(`${service}|${fault}`));
      for (const name of await readdir(dir)) {
        expect(caseFiles, `${id}/${name}`).toContain(name);
        expect((await lstat(join(dir, name))).isFile(), `${id}/${name}`).toBe(true);
        if (!name.endsWith(".parquet")) continue;
        const metadata = await parquetMetadataAsync(await asyncBufferFromFile(join(dir, name)));
        const footer = [
          metadata.created_by ?? "",
          ...(metadata.key_value_metadata ?? []).flatMap(({ value = "" }) => [
            value,
            Buffer.from(value, "base64").toString("latin1"),
          ]),
        ].join("\n");
        expect(footer, `${id}/${name}`).not.toMatch(
          new RegExp(`${source}|re2ob_|inject|fault`, "i"),
        );
      }
    }
  });

  it("scores a perfect ranking at AC@1 of 1, and a reversed, empty, or missing one at 0", async () => {
    const tasks = await readTasks("re2-ob", dataDir);
    const work = await mkdtemp(join(tmpdir(), "rcaeval-"));
    onTestFinished(() => rm(work, { recursive: true }));
    const score = async (rank: (services: string[]) => string[] | undefined) => {
      const predictions = new Map<CaseId, Prediction>();
      for (const [i, task] of tasks.entries()) {
        const { service } = answers[i]!;
        const others = task.candidates.services.filter((name) => name !== service);
        const ranking = rank([service, ...others]);
        if (ranking !== undefined) predictions.set(task.case, { ranking });
      }
      const predictionsPath = join(work, "predictions.jsonl");
      await writeFile(predictionsPath, writePredictions(predictions));
      return scoreWithOfficialEvaluator({ predictionsPath, scenario: "re2-ob", dataDir, cacheDir });
    };

    const perfect = await score((ranking) => ranking);
    const reversed = await score((ranking) => ranking.reverse());
    const empty = await score(() => []);
    const missing = await score(() => undefined);

    const all = { cases: 90, ac1: 1, ac3: 1, ac5: 1, avg5: 1 };
    expect(perfect.predicted).toBe(90);
    expect(perfect.total).toEqual(all);
    expect(Object.values(perfect.byFault)).toEqual(Array(6).fill({ ...all, cases: 15 }));
    expect(perfect.cases.every(({ rank }) => rank === 1)).toBe(true);
    const none = { cases: 90, ac1: 0, ac3: 0, ac5: 0, avg5: 0 };
    expect(reversed.total).toEqual(none);
    expect(empty.total).toEqual(none);
    expect(missing.predicted).toBe(0);
    expect(missing.total).toEqual(none);
    expect(missing.cases.every(({ rank }) => rank === undefined)).toBe(true);
  }, 300_000);

  it("scores only the cases that it names, and each fault that they have", async () => {
    const work = await mkdtemp(join(tmpdir(), "rcaeval-"));
    onTestFinished(() => rm(work, { recursive: true }));
    const named = answers.slice(0, 7);
    const predictions = new Map<CaseId, Prediction>(
      named.map(({ case: id, service }) => [id, { ranking: [service] }]),
    );
    const predictionsPath = join(work, "predictions.jsonl");
    await writeFile(predictionsPath, writePredictions(predictions));

    const score = await scoreWithOfficialEvaluator({
      predictionsPath,
      scenario: "re2-ob",
      dataDir,
      cacheDir,
      cases: named.map((answer) => answer.case),
    });

    expect(score.total).toEqual({ cases: 7, ac1: 1, ac3: 1, ac5: 1, avg5: 1 });
    expect(score.cases.map((scored) => scored.case)).toEqual(named.map((answer) => answer.case));
    const counts = Map.groupBy(named, (answer) => answer.fault);
    expect(Object.keys(score.byFault).sort()).toEqual([...counts.keys()].sort());
    for (const [fault, cases] of counts) {
      expect(score.byFault[fault]?.cases).toBe(cases.length);
    }
  }, 300_000);
});
