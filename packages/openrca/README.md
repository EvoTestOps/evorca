# @evorca/openrca

OpenRCA benchmark support for evorca. It reads [OpenRCA](https://github.com/microsoft/OpenRCA) tasks, lists the root cause candidates of each scenario, writes predictions in OpenRCA's format, fetches each scenario's answer keys and telemetry, and scores predictions with the official OpenRCA evaluator.

## Scope

- Naming the four OpenRCA scenarios, `bank`, `telecom`, `market-cloudbed-1`, and `market-cloudbed-2`, after the Bank, Telecom, Market/cloudbed-1, and Market/cloudbed-2 systems, and reading the tasks in each scenario's `query.csv`.
- Listing the root cause components and reasons that RCA-Agent's prompt offers for each scenario.
- Converting a `Diagnosis` from `@evorca/core` to and from OpenRCA's prediction JSON. OpenRCA datetimes are wall-clock times at UTC+8.
- Fetching each scenario's answer keys, `query.csv` and `record.csv`, and its telemetry, the logs, metrics, and traces, from the published dataset archives on Google Drive or from copies of them on disk. Each file must match its size and SHA-256 in `src/pinned.ts` or `src/pinned-telemetry.json`.
- Scoring a prediction CSV with OpenRCA's own `main/evaluate.py` at a pinned commit, in the Python environment locked in `evaluator/uv.lock`.
- Reproducing the scores in OpenRCA's archive of RCA-Agent predictions with that evaluator.

## Non-goals

- Parsing the telemetry. `fetchOpenRcaData` writes the CSV files as OpenRCA publishes them, and the agent reads them.
- A command line. `pnpm evorca fetch` and `pnpm evorca reproduce` from [`@evorca/cli`](../cli/README.md) download the data and reproduce the archive scores.
- Running an agent.
- A second implementation of the evaluator. Every score comes from OpenRCA's own code.

## Public API

### `@evorca/openrca`

`src/index.ts` is the entry for an agent runner. It exposes no scoring points.

- `openRcaScenarios` maps each scenario slug, such as `market-cloudbed-1`, to its OpenRCA system, such as `Market/cloudbed-1`. `OpenRcaScenario` is one slug. Each scenario's files live in `<dataDir>/<scenario>/`, where `dataDir` is the benchmark's data directory, `data/benchmarks/openrca` in this repository.
- `readTasks(scenario, dataDir)` returns the tasks in `<dataDir>/<scenario>/query.csv` as `OpenRcaTask` values, in file order. A task's `TaskIndex`, `task_1` to `task_7`, decides which root cause fields the answer needs, and `difficultyOf` gives its `Difficulty`: `task_1` to `task_3` are easy, `task_4` to `task_6` are middle, and `task_7` is hard, as in OpenRCA's `main/evaluate.py`.
- `splitOf(task)` returns the `Split` of a task, `train`, `validation`, or `test`, from the start of the time window in its instruction. It throws on an instruction whose window it cannot read. `splits` lists the parts in that order. See [Split the tasks](#split-the-tasks).
- `openRcaCandidates` maps each scenario slug to its `Candidates`, the `components` and `reasons` that an answer can name. See [Show an agent the candidates](#show-an-agent-the-candidates).
- `formatPrediction(diagnosis)` and `parsePrediction(raw)` convert between a `Diagnosis` and OpenRCA's prediction JSON. `parsePrediction` returns `undefined` for text that is not a valid prediction, so only `{}` parses as no causes.
- `writePredictions(tasks, diagnoses)` returns the prediction CSV for one scenario, with one row per task in the order of `tasks`.

### `@evorca/openrca/dataset`

`src/dataset/index.ts` is the entry for a tool that downloads the dataset, such as `evorca fetch`.

- `fetchOpenRcaData({ scenarios, dataDir })` makes sure that the answer keys and the telemetry of each scenario exist in `<dataDir>/<scenario>/` and match their pinned size and SHA-256. It is an async generator that yields a `FileProgress` for each file: `present` for a file that is already there, `fetching` when a download starts, and `fetched` when the download matches and has its final name. Each `FileProgress` has the file's `path` and its pinned `bytes` and `sha256`. It throws before any download if a file on disk does not match, or if the missing files need more than the free space in `dataDir`.
- `fetchOpenRcaData({ scenarios, dataDir, files: answerKeyFiles })` fetches only the answer keys, as `evorca reproduce` does. `answerKeyFiles` maps each answer key's path in the archives, such as `Telecom/query.csv`, to its pinned size and SHA-256.
- `fetchOpenRcaData({ scenarios, dataDir, localArchives })` reads the archives at the paths in `localArchives` instead of their copies on Google Drive. The size of each file decides which archive it replaces, and each file read from it must match its pinned size and SHA-256. A path whose size matches no archive fails before any download, and the message lists the size of each archive.
- When Google Drive answers a request with a web page instead of the archive's bytes, as it does once a file's download quota is used up, `fetchOpenRcaData` fails with a message that names the archive, its link for a browser, and the `pnpm evorca fetch` command that reads the archive from disk. See [Download an archive yourself](#download-an-archive-yourself).

### `@evorca/openrca/scoring`

`src/scoring/index.ts` is the entry for a scorer. An agent runner never imports it.

- `scoreWithOfficialEvaluator({ predictionsPath, scenario, dataDir, cacheDir })` scores a prediction CSV and returns one `ScoredRow` per task.
- `summarize(rows)` returns a `Summary` with the strict and partial `Accuracy` for each `Difficulty` and in total.
- `reproduceArchive({ scenario, dataDir, cacheDir })` scores the archived RCA-Agent predictions of one scenario in two stages. It returns the number of `tasks` and one `Stage` for each stage, `published` and `roundTripped`. A `Stage` holds one `ScoredRow` per task and one `Mismatch` per score that differs from the archive.
- `evaluatorVersions(cacheDir)` returns the `--version` output of uv and of the evaluator's Python.
- `readScoringPoints(scenario, dataDir)` returns the scoring points of the tasks in `<dataDir>/<scenario>/query.csv`, one text per task, in file order. They state the answers, so an agent may see a task's scoring points only once it has answered it.
- `pinnedInputs` holds the OpenRCA repository and commit, the Drive archives, and the SHA-256 of each answer key, for a report that names what produced its scores.

## Lay out a scenario's data

`fetchOpenRcaData` writes each scenario to its own directory. The answer keys sit beside the telemetry:

```text
<dataDir>/<scenario>/
  query.csv
  record.csv
  telemetry/<YYYY_MM_DD>/<log|metric|trace>/<file>.csv
```

Mount only `<scenario>/telemetry/` into an agent's container. `query.csv` and `record.csv` hold the answers, so they stay on the host.

## Write predictions

OpenRCA's evaluator scores one CSV file per scenario, with one prediction per row of `query.csv`. In this example, `investigate` stands for your agent and returns a `Diagnosis`:

```ts
import { writeFile } from "node:fs/promises";
import type { Diagnosis } from "@evorca/core";
import { readTasks, writePredictions } from "@evorca/openrca";

const tasks = await readTasks("telecom", "data/benchmarks/openrca");
const diagnoses = new Map<number, Diagnosis>();
for (const task of tasks) {
  diagnoses.set(task.row, await investigate(task.instruction));
}
await writeFile("predictions.csv", writePredictions(tasks, diagnoses));
```

A task with no entry in `diagnoses` gets the empty prediction `{}`, which scores 0.

## Split the tasks

A method that learns from tasks cannot be scored on the tasks it learned from, so every scenario has a fixed train, validation, and test split, and every method is reported on its test part. Each instruction names a 30-minute time window, such as `March 6, 2021, from 23:30 to March 7, 2021, at 00:00`, and a task belongs to the part in which its window starts. The split goes by window because tasks that share a window ask about the same failure, and by day so that a method learns from earlier days and is tested on later ones, as it would be in production.

| Scenario          | Train                        | Validation                 | Test                | Train tasks | Validation tasks | Test tasks |
| ----------------- | ---------------------------- | -------------------------- | ------------------- | ----------: | ---------------: | ---------: |
| telecom           | before May 24, 2020          | May 24 and 25, 2020        | from May 26, 2020   |          16 |                6 |         29 |
| bank              | before March 8, 2021         | March 8 and 9, 2021        | from March 10, 2021 |          43 |               21 |         72 |
| market-cloudbed-1 | March 20, 2022, before 19:00 | March 20, 2022, from 19:00 | from March 21, 2022 |          23 |               10 |         37 |
| market-cloudbed-2 | March 20, 2022, before 19:00 | March 20, 2022, from 19:00 | from March 21, 2022 |          24 |                8 |         46 |

No bank window starts on March 8, 2021. In telecom the parts are rows 0 to 15, 16 to 21, and 22 to 50 of `query.csv`. To pick the test tasks of a scenario:

```ts
import { readTasks, splitOf } from "@evorca/openrca";

const tasks = await readTasks("telecom", "data/benchmarks/openrca");
const test = tasks.filter((task) => splitOf(task) === "test");
```

## Show an agent the candidates

RCA-Agent's prompt for each system lists every root cause component and reason that an answer can name. The evaluator compares names exactly, so an agent with these lists never loses a point to a name that the system does not use. An agent without them must find the names in the telemetry, which is a harder task. Whether an agent sees the lists is part of its setup, so state it with every result. RCA-Agent always sees them.

`openRcaCandidates` holds the lists:

| Scenario          | Components | Reasons |
| ----------------- | ---------: | ------: |
| bank              |         14 |       8 |
| telecom           |         43 |       5 |
| market-cloudbed-1 |         56 |      15 |
| market-cloudbed-2 |         56 |      15 |

`pnpm --filter @evorca/openrca extract-candidates` runs the maintainer script `scripts/extract-candidates.ts`. The script reads the lists from `rca/baseline/rca_agent/prompt/basic_prompt_<System>.py` at the commit in `src/pinned.ts` and writes them to `src/candidates.json`. Both Market scenarios read `basic_prompt_Market.py`. The prompts end some names with a space, and the script trims them. When the answer keys are in `data/benchmarks/openrca/`, `src/candidates.test.ts` checks that the lists include every component and reason in each scenario's `record.csv`.

## Fetch the data

OpenRCA publishes its dataset on Google Drive as three zip archives of about 3 GB each. `fetchOpenRcaData` reads only the files it needs out of the archives, through HTTP Range requests, and checks each file against its pinned size and SHA-256 before it keeps the file. `query.csv` holds the tasks and their scoring points. `record.csv` lists the failures behind them. The telemetry is much larger once unpacked:

| Scenario          | Telemetry files | Telemetry size | Kinds              |
| ----------------- | --------------: | -------------: | ------------------ |
| bank              |              40 |       26.40 GB | log, metric, trace |
| telecom           |              90 |       17.66 GB | metric, trace      |
| market-cloudbed-1 |              16 |       11.94 GB | log, metric, trace |
| market-cloudbed-2 |              16 |       12.66 GB | log, metric, trace |
| All scenarios     |             162 |       68.65 GB |                    |

You need network access to drive.usercontent.google.com, unless you [download the archive yourself](#download-an-archive-yourself). From the repository root, run:

```sh
pnpm evorca fetch --benchmark=openrca --scenario=telecom
```

The command writes the answer keys and the telemetry of `telecom` to `data/benchmarks/openrca/telecom/`. To fetch more scenarios, repeat `--scenario`. To fetch all four, leave it out. The command prints a line when a download starts and a line when it is done, and one line for each file that is already present.

Before it downloads anything, the command checks the files that are present and compares the size of the missing files with the free space in `data/benchmarks/openrca/`. If a file on disk does not match, the command fails and names the file to delete. If the missing files do not fit, it fails and prints both sizes in GB. A file that is present and matches stays as it is, so a second run downloads nothing.

The archives also hold `.DS_Store` files, which the command skips. `pnpm --filter @evorca/openrca pin-telemetry` runs the maintainer script `scripts/pin-telemetry.ts`, which reads every telemetry file in the archives once and writes its size and SHA-256 to `src/pinned-telemetry.json`. Like the other pins in `src/pinned.ts`, change that file only together with the expected results below.

### Download an archive yourself

Google Drive limits how often people can download a shared file. Once a file reaches the limit, Drive answers every request for it with a "Quota exceeded" page for up to 24 hours. The command then stops and names the archive to download in a browser:

```text
Google Drive refused the download (quota exceeded).
Download Telecom.zip (3.07 GB) from https://drive.google.com/file/d/1cyOKpqyAP4fy-QiJ6a_cKuwR7D46zyVe/view yourself, then run:
  pnpm evorca fetch --benchmark=openrca --scenario=telecom --archive=<path>
```

Each archive holds the files of these scenarios:

| Archive     | Scenarios                            |             Size | Link                                                                     |
| ----------- | ------------------------------------ | ---------------: | ------------------------------------------------------------------------ |
| Bank.zip    | bank                                 | 2829139841 bytes | <https://drive.google.com/file/d/1enBrdPT3wLG94ITGbSOwUFg9fkLR-16R/view> |
| Telecom.zip | telecom                              | 3071992930 bytes | <https://drive.google.com/file/d/1cyOKpqyAP4fy-QiJ6a_cKuwR7D46zyVe/view> |
| Market.zip  | market-cloudbed-1, market-cloudbed-2 | 2865427796 bytes | <https://drive.google.com/file/d/1aDbqFHhYGgywLDfq54O7Ln8wgiv-BqGJ/view> |

To fetch a scenario from an archive on disk:

1. Open the archive's link in a browser and download the file.
2. If the browser shows the same "Quota exceeded" page, download a copy from your own Drive, which has its own quota. Sign in to Google, open the link, and add the file to My Drive as a shortcut. In My Drive, right-click the shortcut, click **Make a copy**, and download the copy. You can delete the copy afterwards.
3. Pass the path of the zip file to `--archive`:

   ```sh
   pnpm evorca fetch --benchmark=openrca --scenario=telecom --archive=$HOME/Downloads/Telecom.zip
   ```

The command reads the files out of the archive on disk and checks each file against its pinned size and SHA-256, as it does for a download from Drive. The size of the zip file tells the command which archive it is. If the size matches no archive, for example because the download stopped early, the command fails and lists the size of each archive. Pass the zip file as you downloaded it. Safari unpacks a zip file after the download unless you turn off **Open "safe" files after downloading** in its settings. Write `$HOME` instead of `~`, because the shell does not expand `~` after `=`. To pass more than one archive, repeat `--archive`.

## Score predictions

`scoreWithOfficialEvaluator` runs OpenRCA's `main/evaluate.py` at the commit in `src/pinned.ts`. The first call clones that commit into `<cacheDir>/openrca/` and creates the Python environment that `evaluator/uv.lock` pins, so you need git, [uv](https://docs.astral.sh/uv/), and network access to github.com. uv downloads Python 3.11 if you do not have it.

```ts
import { scoreWithOfficialEvaluator, summarize } from "@evorca/openrca/scoring";

const rows = await scoreWithOfficialEvaluator({
  predictionsPath: "predictions.csv",
  scenario: "telecom",
  dataDir: "data/benchmarks/openrca",
  cacheDir: ".cache",
});
const { total } = summarize(rows);
console.log(`strict ${total.strict}, partial ${total.partial}`);
```

Strict accuracy is the share of tasks with a score of 1. Partial accuracy is the mean score.

## Reproduce the archive scores

OpenRCA publishes the predictions of its RCA-Agent in `rca/archive/`. `reproduceArchive` scores the archived predictions of one scenario twice with the official evaluator. Stage 1 scores the predictions as published. Stage 2 scores them after a round trip through `parsePrediction`, `formatPrediction`, and `writePredictions`. In both stages, each row's score must equal the archived score rounded to two decimals, because the evaluator rounds its scores to two decimals. Each `Mismatch` names a row whose score differs.

```ts
import { reproduceArchive } from "@evorca/openrca/scoring";

const { tasks, roundTripped } = await reproduceArchive({
  scenario: "telecom",
  dataDir: "data/benchmarks/openrca",
  cacheDir: ".cache",
});
console.log(`${roundTripped.mismatches.length} of ${tasks} scores differ after the round trip`);
```

Like `scoreWithOfficialEvaluator`, the first call needs git, uv, and network access to github.com. To check every scenario and print a report, run [`evorca reproduce`](../cli/README.md#reproduce-the-archive-scores) from the repository root. The expected result is:

| Scenario          | Rows | Stage 1 matches | Stage 2 matches | Strict accuracy | Partial accuracy |
| ----------------- | ---: | --------------: | --------------: | --------------: | ---------------: |
| bank              |  136 |             136 |             136 |          14.71% |           22.55% |
| telecom           |   51 |              51 |              51 |          23.53% |           28.08% |
| market-cloudbed-1 |   70 |              70 |              70 |           4.29% |           12.49% |
| market-cloudbed-2 |   78 |              78 |              78 |           3.85% |           12.82% |
| All scenarios     |  335 |             335 |             335 |          11.34% |           19.02% |
