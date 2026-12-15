# @evorca/rcaeval

RCAEval benchmark support for evorca. It downloads the RE2 cases of [RCAEval](https://github.com/phamquiluan/RCAEval) from [its dataset on Hugging Face](https://huggingface.co/datasets/phamquiluan/RCAEval) into directories that hide each case's answer, reads one task per case, parses an agent's ranking of the root cause services, and scores predictions with RCAEval's own evaluator.

## Scope

- The three RE2 scenarios, `re2-ob`, `re2-ss`, and `re2-tt`, which ran the Online Boutique, Sock Shop, and Train Ticket systems. Each scenario has 90 cases: six faults, `cpu`, `mem`, `disk`, `socket`, `delay`, and `loss`, injected into each of five services, three times each.
- Fetching each case from the dataset at a pinned revision. Each file must match its size and SHA-256 in `src/pinned-files.json`.
- One task per case, with what `rcaeval-agent export` gives an agent: the inject time, the standard window, the telemetry files, and the candidate services.
- Parsing an agent's ranking, and writing the predictions file that `rcaeval-agent evaluate` reads.
- Scoring a predictions file with `rcaeval-agent evaluate` from RCAEval 1.12.3, in the Python environment locked in `evaluator/uv.lock`. The scores are AC@1, AC@3, AC@5, and Avg@5 at the service level, over all cases and for each fault.
- The answer key, with the split group of each case, and a fixed train, validation, and test split that keeps each group in one part.

## Non-goals

- RE1, which has metrics only, and RE3, whose faults are in the code.
- The indicator level. A task lists the candidate services and not the metrics, so an answer names services, and the scores are at the service level only.
- Parsing the telemetry. The agent reads the Parquet files as the dataset publishes them.
- A command line. `evorca --benchmark=rcaeval`, in [`@evorca/cli`](../cli/README.md), runs the benchmark through this package.
- Running an agent.
- A second implementation of the evaluator. Every score comes from RCAEval's own code.

## Public API

### `@evorca/rcaeval`

`src/index.ts` is the entry for an agent runner. It exposes nothing from the answer key.

- `rcaEvalScenarios` maps each scenario, such as `re2-ob`, to its system, such as `Online Boutique`. `RcaEvalScenario` is one scenario.
- `readTasks(scenario, dataDir)` returns one `RcaEvalTask` for each case directory in `<dataDir>/<scenario>/`, in case id order. A task is `{ benchmark: "rcaeval", scenario, case, instruction, candidates: { services } }`, the object that an agent reads as `/task.json`. `case` is a `CaseId`, such as `re2-ob-02faf42f`. See [What an agent sees](#what-an-agent-sees).
- `casePath(dataDir, scenario, id)` returns the directory of a case, which an agent's container mounts read-only.
- `parsePrediction(raw)` parses an agent's `prediction.json`, `{"ranking": ["cartservice", ...]}`, the most likely root cause first, into a `Prediction`. It returns `undefined` for any other text, including an object with a key besides `ranking`.
- `writePredictions(predictions)` returns the predictions file for one scenario, with one line `{"case_id": ..., "ranks": [...]}` for each entry of `predictions`, a map from `CaseId` to `Prediction`.

### `@evorca/rcaeval/dataset`

`src/dataset/index.ts` is the entry for a tool that downloads the dataset.

- `fetchRcaEvalData({ scenarios, dataDir })` makes sure that each case of each scenario exists in `<dataDir>/<scenario>/<case>/` and that each file matches its pinned size and SHA-256. It is an async generator that yields a `FileProgress` for each file: `present` for a file that is already there, `fetching` when a download starts, and `fetched` when the download matches and has its final name. It throws before any download if a file on disk does not match, or if the missing files need more than the free space in `dataDir`.

### `@evorca/rcaeval/scoring`

`src/scoring/index.ts` is the entry for a scorer. An agent runner never imports it.

- `answerKey(scenario)` returns one `Answer` for each case, in case id order: the `service` and `fault` of the injection, its `repetition` from 1, and the case's split `group`. `faults` lists the six `Fault` values.
- `splitOf(task)` returns the `Split` of a task, `train`, `validation`, or `test`, from the service and fault of its answer. It takes any object with the task's `scenario` and `case`, and throws on a case that the scenario does not have. `splits` lists the parts in that order. See [Split the cases](#split-the-cases).
- `scoreWithOfficialEvaluator({ predictionsPath, scenario, dataDir, cacheDir, cases })` scores a predictions file against the cases in `cases`, or against every case of the scenario without `cases`, and returns a `Score`: the number of cases with a prediction, the `Accuracy` over the scored cases and for each fault that they have, and the rank of the root cause service in each case.
- `pinnedInputs` holds the dataset and its revision, for a report that names the data behind its scores.

## Lay out a scenario's data

The dataset names each case's directory after its answer, such as `re2ob_checkoutservice_cpu_1`. `fetchRcaEvalData` writes each case under its case id instead:

```text
<dataDir>/<scenario>/<case>/
  inject_time.txt
  metrics.parquet
  logs.parquet      every case but one of re2-tt
  traces.parquet    re2-ob and re2-tt
```

A case id is the scenario and the first eight hex digits of the SHA-256 of the case's `metrics.parquet`, so it is the same on every machine. Nothing in `<dataDir>` names an answer. The answer key comes from the pinned file names in this package. Mount one case's directory, read-only, into an agent's container.

## What an agent sees

The tasks follow the blind task view that `rcaeval-agent export` writes, described in RCAEval's [`docs/AGENTS.md`](https://github.com/phamquiluan/RCAEval/blob/3c3e25f3f50a511beb777117b63ead4acb8fdf5a/docs/AGENTS.md), with these differences:

|             | `rcaeval-agent export`                                                                                                                                  | `@evorca/rcaeval`                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Source      | The zip archives on Zenodo                                                                                                                              | The Parquet files on Hugging Face                              |
| Case id     | `re2-ob-0001` to `re2-ob-0090`, in the order of the SHA-256 of `re2-ob:<service>_<fault>/<n>`                                                           | `re2-ob-` and 8 hex digits of the SHA-256 of `metrics.parquet` |
| Telemetry   | `metrics.csv`, `metrics_raw.csv`, `logs.csv`, `traces.csv`, and the derived `logts.csv`, `tracets_err.csv`, `tracets_lat.csv`, and `log_templates.json` | `metrics.parquet`, `logs.parquet`, and `traces.parquet`        |
| Inject time | In `task.json`                                                                                                                                          | In the instruction and in `inject_time.txt`                    |
| Candidates  | `candidate_services` and `candidate_indicators`                                                                                                         | `candidates.services`                                          |
| Answer      | Services or `<service>_<indicator>` metrics                                                                                                             | Services                                                       |

- An agent that knows how `rcaeval-agent export` numbers the cases and knows the five root cause services can compute the answer of each RCAEval case id, because the order comes from the answer. A case id here comes from telemetry that the agent already has.
- The dataset on Hugging Face has no derived series, so an agent that wants them computes them from the logs and traces.
- The candidate services come from the columns of `metrics.parquet` by RCAEval's rules: no `time` columns, no `_latency-50`, `_latency-90` read as `_latency`, the service is the text before the first `_`, and a `-db` container folds into its service. `rcaeval-agent export` reads the columns of the `simple_metrics.csv` file on Zenodo, which the dataset on Hugging Face does not have.
- The columns differ from case to case, so a case has 11 to 14 candidate services. A few columns appear in one or two cases only, such as `istio-init_mem`, and the same rules make candidates of them too, such as `istio-init`.

The instruction keeps the words of RCAEval's case prompt, says that the fault is in one service, and asks for 5 to 10 services, as RCAEval's system prompt does. For example:

```text
Case re2-ob-02faf42f: a fault was injected into one service of the Online Boutique system at 1705699619 (Unix seconds). The standard window is 1705699019 to 1705700219. Available telemetry: logs.parquet, metrics.parquet, traces.parquet. Rank 5 to 10 candidate services, most likely root cause first.
```

The files are Parquet with Zstandard compression. DuckDB reads them, and so does pandas with pyarrow.

## Fetch the data

| Scenario | Files | Size on Hugging Face |
| -------- | ----: | -------------------: |
| re2-ob   |   360 |              0.92 GB |
| re2-ss   |   270 |              0.10 GB |
| re2-tt   |   359 |              1.97 GB |

The files take the same space on disk. You need network access to huggingface.co. In this example, `report` stands for your own progress output:

```ts
import { fetchRcaEvalData } from "@evorca/rcaeval/dataset";

for await (const file of fetchRcaEvalData({
  scenarios: ["re2-ob"],
  dataDir: "data/benchmarks/rcaeval",
})) {
  report(file.status, file.path);
}
```

A file that is present and matches stays as it is, so a second run downloads nothing. A download goes to a temporary file, and `fetchRcaEvalData` renames it into place only when it matches, so an interrupted run never leaves a wrong file under a final name.

`pnpm --filter @evorca/rcaeval pin-files` runs the maintainer script `scripts/pin-files.ts`, which lists the RE2 files of the dataset at the revision in `src/pinned.ts` and writes the size and SHA-256 of each to `src/pinned-files.json`. A new revision can change the telemetry and the case ids, so scores from two revisions do not compare.

## Write predictions

In this example, `investigate` stands for your agent and returns its ranking, the most likely root cause first:

```ts
import { writeFile } from "node:fs/promises";
import { readTasks, writePredictions, type CaseId, type Prediction } from "@evorca/rcaeval";

const tasks = await readTasks("re2-ob", "data/benchmarks/rcaeval");
const predictions = new Map<CaseId, Prediction>();
for (const task of tasks) {
  predictions.set(task.case, { ranking: await investigate(task) });
}
await writeFile("predictions.jsonl", writePredictions(predictions));
```

A case with no entry in `predictions` gets no line, and the evaluator counts it as a miss. So does an answer that `parsePrediction` rejects, if you leave it out of the map.

## Score predictions

`scoreWithOfficialEvaluator` runs `rcaeval-agent evaluate` from RCAEval 1.12.3. RCAEval's evaluator reads the answers from the answers file that `rcaeval-agent export` writes, so `scoreWithOfficialEvaluator` writes that file from the answer key and the candidates of each case, in a temporary directory. The first call creates the Python environment that `evaluator/uv.lock` pins in `<cacheDir>/rcaeval/venv/`, so you need [uv](https://docs.astral.sh/uv/) and network access to pypi.org. uv downloads Python 3.12 if you do not have it. The environment holds RCAEval without its extras, so it has no PyTorch.

```ts
import { scoreWithOfficialEvaluator } from "@evorca/rcaeval/scoring";

const score = await scoreWithOfficialEvaluator({
  predictionsPath: "predictions.jsonl",
  scenario: "re2-ob",
  dataDir: "data/benchmarks/rcaeval",
  cacheDir: ".cache",
});
console.log(`AC@1 ${score.total.ac1}, Avg@5 ${score.total.avg5}, CPU ${score.byFault.cpu?.avg5}`);
```

To score only some cases, such as those of a pilot, pass their ids as `cases`. The evaluator then reads the answers of those cases only, so its totals cover only them, and a line in the predictions file for another case is an error.

AC@k is the share of cases whose root cause service is among the first k services of the ranking. The evaluator trims and lower-cases each name, and it reads `cartservice_cpu` as `cartservice`. Avg@5 is the mean of AC@1 to AC@5. When the `re2-ob` data is in `data/benchmarks/rcaeval/`, `src/data.test.ts` checks that a ranking with the answer first scores an AC@1 of 1 and that the same ranking reversed scores 0.

## Split the cases

A method that learns from cases cannot be scored on the cases it learned from, so every scenario has a fixed train, validation, and test split, and every method is reported on its test part. The three repetitions of a service and fault are near duplicates: the same injection into the same service, recorded three times. So the split goes by `group` from `answerKey`, such as `checkoutservice_cpu`, and all three repetitions land in the same part. A split by case would put copies of one answer in two parts.

Each scenario has one group for each of its five services and six faults. Within each fault, one group is in validation, two groups are in train for `cpu`, `disk`, and `delay`, and one for `mem`, `socket`, and `loss`, and the rest are in test. The services take the parts in name order, and the start moves two services on from one fault to the next, so every service has three groups in test and one or two in each of the other parts. The split depends on the answer key only, never on a case id or on the order of the tasks.

| Part       | Cases per scenario | Cases per fault | All scenarios |
| ---------- | -----------------: | --------------: | ------------: |
| train      |                 27 |          3 or 6 |            81 |
| validation |                 18 |               3 |            54 |
| test       |                 45 |          6 or 9 |           135 |

Validation holds one group of every fault, so it is 20% of a scenario rather than the 13% of OpenRCA's split. To pick the test tasks of a scenario:

```ts
import { readTasks } from "@evorca/rcaeval";
import { splitOf } from "@evorca/rcaeval/scoring";

const tasks = await readTasks("re2-ob", "data/benchmarks/rcaeval");
const test = tasks.filter((task) => splitOf(task) === "test");
```

`splitOf` reads the answer key, so it lives in the scoring entry. No agent sees a task's part, and the case id stays opaque.
