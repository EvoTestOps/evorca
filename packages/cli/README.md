# @evorca/cli

The `evorca` command. From the repository root, `pnpm evorca` runs it without a build or a publish step.

## Scope

- An interactive shell in the terminal, built with [OpenTUI](https://github.com/anomalyco/opentui), which `evorca` opens when it runs without arguments. It opens on a home screen with the evorca wordmark and an input line, then shows a transcript of the session above the input line. A footer shows the working directory and the version.
- The slash commands `/help`, `/benchmark`, and `/exit`. `/benchmark` picks scenarios, tasks, and an agent, then runs `evorca evaluate` in the shell's process, in the view of `evorca watch`.
- `evorca fetch`, which downloads the answer keys and the telemetry of a benchmark's scenarios into `data/benchmarks/<benchmark>/<scenario>/` at the repository root, or reads them from dataset archives on disk.
- `evorca reproduce`, which downloads only the answer keys and checks that evorca reproduces the scores that a benchmark publishes. It keeps the scorer's checkout and environment in `.cache/` at the repository root.
- `evorca evaluate`, which runs an agent from `agents/` on a benchmark's scenarios, one Docker container per task and several tasks at a time, scores the answers, and keeps each run in `data/runs/<benchmark>/<scenario>/` at the repository root. A run that stops can resume from its last finished task. `--runs` repeats a run with the same settings. An agent that calls a model reaches the Anthropic API or Fireworks only through a proxy that holds the API key and the budgets.
- `evorca optimize`, which improves the skill library of an agent that keeps skills, such as `skills`, with a method, GEPA or Meta-Harness, on the train and validation tasks of a benchmark's split, evaluating each candidate with `evorca evaluate`, and then tests the seed and the best candidate on the test tasks. It keeps each optimization in `data/optimizations/<benchmark>/` at the repository root, and a stopped optimization resumes without paying for a result again.
- `evorca report`, which prints the mean, the spread, the cost, and the wall time of finished runs from their folders.
- `evorca watch`, which shows a run full screen while it runs: its progress, each task as a dot, and the commands, output, and reasoning of one task's agent. It reads the run folder and never changes the run.
- Two benchmarks, `openrca` through [`@evorca/openrca`](../openrca/README.md) and `rcaeval` through [`@evorca/rcaeval`](../rcaeval/README.md). The commands, the shell, and the view run a benchmark through the `Benchmark` of `src/benchmarks.ts`. `src/openrca.ts` and `src/rcaeval.ts` give those of `openrca` and `rcaeval`, and the `benchmarks` table in `src/main.ts` names them. The shell's `/benchmark` runs `openrca` only. A `Benchmark` may also have a `split`: the train, validation, or test part of each task, and the metric of a task that a method which learns from tasks maximizes. `openrca` has the split of [`@evorca/openrca`](../openrca/README.md#split-the-tasks) and maximizes the partial score. `rcaeval` has the split of [`@evorca/rcaeval/scoring`](../rcaeval/README.md#split-the-cases) and maximizes Avg@5.

## Non-goals

- An agent in the shell. Every message in the shell gets the same reply until one is connected.
- Benchmark logic. Each benchmark package owns its scenarios, its files, how to download them, and how to score them. The command only parses the command line and prints results.
- Configuration, themes, and mouse input.
- Publishing to npm. The package is private, and `pnpm evorca` runs its TypeScript source through tsx.

## Public API

The package exports no modules. Its interface is the command:

```sh
evorca
evorca fetch --benchmark=<benchmark> [--scenario=<scenario>...] [--archive=<path>...]
evorca reproduce --benchmark=<benchmark> [--scenario=<scenario>...] [--archive=<path>...]
evorca evaluate --benchmark=<benchmark> --agent=<agent> [--scenario=<scenario>...]
                [--runs=<count>] [--rows=[<scenario>:]<row>,...] [--jobs=<count>]
                [--model=<model>] [--effort=<effort>] [--budget-usd=<dollars>]
                [--task-budget-usd=<dollars>] [--skills-from=<run ID>]
                [--skills-mode=<learning|frozen>] [--plain]
evorca evaluate --benchmark=<benchmark> --resume=<run ID> [--scenario=<scenario>...]
                [--jobs=<count>] [--budget-usd=<dollars>] [--plain]
evorca optimize --benchmark=<benchmark> --agent=<agent> --method=<method>
                [--scenario=<scenario>...] --budget-usd=<dollars> --max-metric-calls=<count> --test-budget-usd=<dollars>
                [--rows=[<scenario>:]<row>,...] [--test-runs=<count>] [--jobs=<count>]
                [--iterations=<count>] [--proposal-budget-usd=<dollars>]
                [--seed-from=<optimization ID>] [--model=<model>] [--effort=<effort>]
                [--task-budget-usd=<dollars>]
evorca optimize --benchmark=<benchmark> --resume=<optimization ID> [--jobs=<count>]
                [--budget-usd=<dollars>] [--max-metric-calls=<count>]
                [--test-budget-usd=<dollars>]
evorca report --benchmark=<benchmark> [--scenario=<scenario>...] <run ID>...
evorca watch --benchmark=<benchmark> [--scenario=<scenario>...] [<run ID>]
evorca drift --benchmark=<benchmark> [--scenario=<scenario>...]
             [--baseline=<run ID>...] [<run ID>...]
```

- Without arguments, `evorca` opens the [interactive shell](#use-the-shell).
- `--benchmark` is required. The benchmarks are `openrca` and `rcaeval`.
- `--scenario` names one scenario and can repeat. Without it, the command uses every scenario of the benchmark. The `openrca` scenarios are `bank`, `telecom`, `market-cloudbed-1`, and `market-cloudbed-2`, and the `rcaeval` scenarios are `re2-ob`, `re2-ss`, and `re2-tt`.
- `--agent` is required by `evorca evaluate`, unless it resumes a run. The agents are `random`, [`react`](../../agents/react/README.md), [`loglead`](../../agents/loglead/README.md), [`dspy-react`](../../agents/dspy-react/README.md), [`skills`](../../agents/skills/README.md), and `loglead-skills`, the `loglead` agent with the `skills` agent's library, which runs the `loglead` image.
- `--archive` names a dataset archive on disk and can repeat. `evorca fetch` and `evorca reproduce` read the files of that archive from disk instead of downloading them, and check them in the same way. See [Fetch a scenario](#fetch-a-scenario). `rcaeval` has no archive to read.
- `--runs` sets how many complete runs `evorca evaluate` makes, one after another, with the same settings. Without it, the command makes one run. See [Repeat a run](#repeat-a-run).
- `--rows` limits `evorca evaluate` to some rows of each scenario's list of tasks, which for `openrca` is its `query.csv` and for `rcaeval` its cases in case id order, counted from 0, such as `--rows=0,7,21` for a pilot. Without it, the command runs every task. It can repeat, and a value that starts with a scenario, such as `--rows=bank:3,4`, gives the rows of that scenario only. So `--rows=0,7 --rows=bank:3,4` runs rows 0 and 7 of each scenario but `bank`, and rows 3 and 4 of `bank`. The values for one scenario add up, so `--rows=bank:3 --rows=bank:4` also runs rows 3 and 4 of `bank`.
- `--jobs` sets how many tasks `evorca evaluate` runs at once. Without it, the command uses the `jobs` of the run it resumes, or else the agent's `jobs`.
- `--model` and `--effort` set the model that the agent calls and its effort. The models are `claude-sonnet-5` on the Anthropic API and six open-weight models on [Fireworks](#evaluate-on-fireworks): `accounts/fireworks/models/kimi-k3p1-pro`, `accounts/fireworks/models/qwen3p8-max`, `accounts/fireworks/models/glm-5p3`, `accounts/fireworks/models/glm-5p3-flash`, `accounts/fireworks/models/deepseek-v4p1-flash-1017`, and `accounts/fireworks/models/deepseek-v4p1-flash-1214`. The default is `claude-sonnet-5`, and each model's default effort is `high`. The efforts are `low`, `medium`, `high`, `xhigh`, and `max`.
- `--skills-from` names an earlier run of an agent that keeps skills, such as `skills` or `loglead-skills`. The new run starts with a copy of that run's `skills/` folder for each scenario. `--skills-mode` is `learning` or `frozen`. A `learning` run shows the model the feedback on each task, such as its scoring points, after its answer and lets it change the library. A `frozen` run uses the library and changes nothing. Without either option the run is `learning` and starts with an empty library, and with `--skills-from` alone it is `frozen`. A resume keeps the mode of the run. To measure what a library is worth, learn on some rows, then run other rows with `--skills-from=<that run> --rows=<the other rows>`.
- `--budget-usd` caps what the run spends on the model, in US dollars, and defaults to 50. `--task-budget-usd` caps what each task spends and defaults to 2.
- The four model flags apply only to an agent that calls a model.
- `--resume` continues the run with that ID. The run keeps its agent, seed, rows, and model settings. `--jobs` and `--budget-usd` can change. With `--scenario`, the command resumes only those scenarios of the run. Resuming one run of a `--runs` series finishes the whole series.
- `evorca optimize` takes `--agent`, an agent that keeps skills, `--method`, `gepa` or `meta-harness`, and three budgets, and the `--rows`, `--jobs`, and model flags of `evorca evaluate`. `--resume` continues an optimization. See [Optimize the skill library](#optimize-the-skill-library) for these and its other flags.
- `evorca report` takes one or more run IDs. With `--scenario`, it reports only those scenarios.
- `evorca watch` takes one run ID or none. Without one, it follows the newest run in the folders of the scenarios.
- `EVORCA_SEED`, a non-negative integer in the environment, sets the seed of `evorca evaluate`, and of every evaluation of `evorca optimize`. Without it, the command picks a seed and prints it, or uses the seed of the run it resumes.
- `ANTHROPIC_API_KEY` and `FIREWORKS_API_KEY` in the environment are the API keys for a model on the Anthropic API and on Fireworks. `pnpm evorca` reads them from `.env` at the repository root if the file exists. The command removes both from its environment before it starts any process.
- `EVORCA_UPSTREAM_URL` replaces the API of the model's provider, `https://api.anthropic.com` or `https://api.fireworks.ai/inference`, as the API that the model proxy calls, such as with a mock in a test.

`evorca fetch` prints one line for each file that is already present, and two lines for each file that it downloads: one when the download starts and one when it is done. A line has the status, the path, and the size in bytes. A `present` or `fetched` line also has the SHA-256:

```text
present  data/benchmarks/openrca/telecom/query.csv  20356 bytes  sha256 c2726ea18183a05c83dfb22796d20cb7a371ce4db51ce3da3fda3f6e793735b5
fetching  data/benchmarks/openrca/telecom/telemetry/2020_04_11/trace/trace_span.csv  1165827254 bytes
fetched  data/benchmarks/openrca/telecom/telemetry/2020_04_11/trace/trace_span.csv  1165827254 bytes  sha256 4a75e1ac9430d7b19b14f77dd985bef9e3252c46b59c8b2afa5dae9bcda788dd
```

`evorca reproduce` prints the same lines for the answer keys, then a report. It exits with code 1 if a score differs from the published score.

Both commands exit with code 1 and list the valid choices if the command, the benchmark, or a scenario is unknown. They also exit with code 1, and print the reason, if an `--archive` matches no archive of the benchmark, if a file on disk does not match its pinned hash, if the missing files need more than the free disk space, or if a download fails. The free-space message gives both sizes in GB. When Google Drive refuses a download because the file's quota is used up, the message names the archive, its link for a browser, and the command to run with `--archive` once you have downloaded it.

`evorca evaluate` prints one line per task, then the outcomes and the accuracy of each scenario. It exits with code 1 and lists the agents if `--agent` is missing or unknown. Before it runs any task, it exits with code 1 if a model flag is given for an agent that calls no model, if an agent that calls a model has no API key, if a scenario's data is missing, with the `evorca fetch` command that downloads it, if a row in `--rows` does not exist, if a `--rows` value names a scenario that the run does not cover, if `--rows` gives a row twice, if Docker does not answer, if a container cannot reach the model proxy, or if the run to resume is missing or has other settings. It names each setting that differs. It exits with code 1 for `--runs` together with `--resume`, because a resumed series keeps its number of runs.

`evorca report` exits with code 1 if a run is missing, if two runs have other settings, or if no run of a scenario is finished. It names each setting that differs.

## Use the shell

You need Node 26.4 or later, because OpenTUI calls its native library through `node:ffi`. Node 26.4 to 26.8 load `node:ffi` only with `--experimental-ffi`, and every Node 26 release prints an `ExperimentalWarning` when `node:ffi` loads. The `evorca` script passes the flag and hides the warning. Only the shell loads OpenTUI, so `evorca fetch` and `evorca reproduce` never load `node:ffi`. From the repository root, run:

```sh
pnpm evorca
```

The shell opens on the home screen. The wordmark is a panel of dots, like an LED display. Its dots switch on one at a time, and every few seconds a few of them dim for a moment. While the input line is empty, its placeholder types out example questions. Type a message and press Enter. After the first message, the transcript replaces the home screen. The transcript is a log. Each line you send appears in it, followed by the reply, and each entry starts with the local time and `you` or `evorca`. These commands are available:

- `/help` lists the commands.
- `/benchmark` picks an evaluation and runs it in the shell, as [Run a benchmark from the shell](#run-a-benchmark-from-the-shell) explains.
- `/exit` closes evorca. ctrl+c does the same.

The shell paints the whole screen in grays on a near-black background, so it looks the same in light and dark terminals. When the terminal is narrower than 73 columns, the plain name replaces the wordmark. In the transcript view, nothing moves while the input line holds text, and the shell does no work until you type or resize the terminal. The shell needs an interactive terminal. When stdin or stdout is not one, as in `echo hi | pnpm evorca`, it prints `evorca needs an interactive terminal.` and exits with code 1.

### Run a benchmark from the shell

`/benchmark` opens a picker of four steps in place of the transcript. ↑ and ↓ move, Enter goes to the next step, and Esc goes back. On the first step, Esc closes the picker.

1. Scenarios. Space chooses a scenario, and several can be chosen. Each line shows the number of tasks and whether the scenario's telemetry is on disk. A scenario without answer keys cannot be chosen, and its line gives the `evorca fetch` command.
2. Tasks. The tasks of each chosen scenario, each with its row, its task index, its difficulty, and the start of its instruction. Every task starts chosen. Space toggles one task, or every task of a scenario on its scenario's line. `e`, `m`, and `h` choose the easy, middle, or hard tasks of the scenario that the cursor is in, or drop them if all of them are chosen. They leave the other scenarios as they are. The picker never shows the scoring points.
3. Agent and runs. ← and → change the agent and the number of runs. For an agent that calls a model, they also change the model, the effort, the run budget, and the task budget, which start at the defaults of `evorca evaluate`. If the agent reads telemetry that a chosen scenario lacks, the step gives the `evorca fetch` command and goes no further.
4. Run. The tasks, the agent, the seed, and the `evorca evaluate` command that repeats the run. A scenario with tasks left out gets its rows in the command as `--rows=<scenario>:<rows>`. The command breaks between flags into lines that fit the screen, each ending in a backslash, and a long list of rows takes several `--rows` values, so a copy of the lines runs as it is. For an agent that calls a model, the step also shows an estimate of the cost: the mean cost per task of the finished runs in `data/runs/` with the same agent, model, and effort, times the tasks to run. Without such a run, it shows no estimate.

Enter on the last step writes the command to the transcript and runs it in the shell's process. The shell shows the run in the view of [`evorca watch`](#watch-a-run), with the lines that the run prints under the feed and the input line below them. When the run ends, the transcript returns with every line that the run printed, the accuracy and the summary among them. ctrl+c stops the run as it stops `evorca evaluate`. Once the run has stopped, the transcript returns, and its last line is the command that resumes the run or finishes the series. A second ctrl+c stops the run at once, prints its lines, and closes evorca. During a run, `/exit` asks first. A second `/exit` stops the run, and evorca prints the run's lines and closes once the run has stopped.

## Fetch a scenario

You need network access to drive.usercontent.google.com. From the repository root, run:

```sh
pnpm evorca fetch --benchmark=openrca --scenario=bank
```

The command writes the answer keys, `query.csv` and `record.csv`, to `data/benchmarks/openrca/bank/` and the telemetry to `data/benchmarks/openrca/bank/telemetry/`. The telemetry of `bank` is 26.40 GB, and the telemetry of all four scenarios is 68.65 GB. A file that is already present and matches its pinned hash stays as it is, so a second run downloads nothing. To fetch all four scenarios, leave out `--scenario`.

Google Drive limits how often people can download a shared file. When Drive refuses a download, the command prints the archive to download in a browser and the command to run next. To read an archive that you downloaded, pass its path:

```sh
pnpm evorca fetch --benchmark=openrca --scenario=bank --archive=$HOME/Downloads/Bank.zip
```

The command needs no network then, and it checks each file as it does for a download. The [`@evorca/openrca` README](../openrca/README.md#download-an-archive-yourself) lists the archives, their sizes, and their links, and explains what to do when the browser also shows the "Quota exceeded" page.

An RCAEval scenario comes from Hugging Face, so you need network access to huggingface.co:

```sh
pnpm evorca fetch --benchmark=rcaeval --scenario=re2-ob
```

The command writes each case of `re2-ob` to its own folder, `data/benchmarks/rcaeval/re2-ob/<case>/`, named by the case's id, which says nothing of its answer. The [`@evorca/rcaeval` README](../rcaeval/README.md#fetch-the-data) gives the size of each scenario. RCAEval publishes no predictions to reproduce, so `evorca reproduce --benchmark=rcaeval` exits with code 1.

## Reproduce the archive scores

OpenRCA publishes the predictions of its RCA-Agent and their scores in `rca/archive/`. `evorca reproduce --benchmark=openrca` scores those predictions with OpenRCA's own evaluator and checks that every score matches. The [`@evorca/openrca` README](../openrca/README.md#reproduce-the-archive-scores) explains the two stages of the check.

You need:

- Node 26.4 or later. `.nvmrc` pins Node 26.
- pnpm, through `npm install -g corepack` and `corepack enable`.
- [uv](https://docs.astral.sh/uv/). uv downloads Python 3.11 and the packages locked in `packages/openrca/evaluator/uv.lock`.
- git.
- Network access to github.com and drive.usercontent.google.com.

From a fresh clone, run:

```sh
pnpm install
pnpm evorca reproduce --benchmark=openrca
```

`evorca reproduce` first downloads the answer keys, `query.csv` and `record.csv`, of each scenario to `data/benchmarks/openrca/`, about 170 KB in all. It reads no telemetry, so it does not need the 68.65 GB that `evorca fetch` downloads. Then it checks out OpenRCA and creates the Python environment in `.cache/openrca/`. A second run skips the work that a previous run finished.

After the lines for the answer keys, `evorca reproduce` prints the pinned inputs and the Node, uv, and Python versions. Then it prints one block per scenario with the matches in each stage, the accuracy per difficulty, and each mismatch. The last block, `All scenarios`, gives the accuracy over the scenarios that the command checked. To check only some scenarios, name each one with `--scenario`. The [`@evorca/openrca` README](../openrca/README.md#reproduce-the-archive-scores) lists the expected result.

## Evaluate an agent

`evorca evaluate` runs an agent on every task of a scenario and scores its answers with the benchmark's own evaluator. The `random` agent draws its answers from the candidates at random, so its accuracy is the chance level that another agent must beat.

You need what [`evorca reproduce`](#reproduce-the-archive-scores) needs, the answer keys in `data/benchmarks/openrca/`, and a running Docker daemon. On macOS, start Docker Desktop. From the repository root, run:

```sh
EVORCA_SEED=7 pnpm evorca evaluate --benchmark=openrca --scenario=telecom --agent=random
```

The first run builds the agent's image from `agents/random/`. The command prints the image, the seed, the git commit, and the Node and Docker versions. Then it runs each task in its own container, prints one line per task with the outcome and the time, and prints the accuracy:

```text
Agent random, image evorca-agent-random:<folder hash>, sha256:<image ID>
Seed 7. Set EVORCA_SEED=7 to repeat this run.
git <commit>
node v26.13.1, docker 28.2.2, daemon 28.2.2
Run 20261117T121537Z-random, 1 task at a time.

telecom: 51 tasks, run folder data/runs/openrca/telecom/20261117T121537Z-random
telecom 1/51 task_2 answered 0.22 s
telecom 2/51 task_4 answered 0.21 s

telecom: 51 answered
  easy      24 tasks  strict  12.50%  partial  12.50%
  middle    18 tasks  strict   0.00%  partial   2.78%
  hard       9 tasks  strict   0.00%  partial  11.00%
  total     51 tasks  strict   5.88%  partial   8.80%
```

A run with the same seed writes the same predictions, byte for byte, whatever its `--jobs`. Without `EVORCA_SEED`, the command picks a seed and prints it. One seed is one sample of the agent's accuracy, so compare agents over several runs with [`--runs`](#repeat-a-run).

With `--jobs=4`, four containers run at once, and the lines come in the order that the tasks finish. If the agent's tasks together ask for more memory than Docker has, the command prints a warning before the first task. On Docker Desktop, set the memory under **Settings** > **Resources**.

In a terminal, the command shows the run full screen in the view of [`evorca watch`](#watch-a-run), with the last four lines that it printed under the feed. When the run ends or stops, the view closes and the command prints every line as above, the accuracy among them, so the scrollback holds the same text either way. `--plain` prints the lines as the run goes instead, as for a run in the background. Without a terminal, as in CI or with output to a file, the command prints the lines.

For a pilot, run a few rows with `--rows=0,7,21`. The command still writes a `predictions.csv` row for every task, because the evaluator matches predictions to tasks by position, and gives the other rows the empty prediction `{}`. The accuracy and `scores.json` cover only the rows of the run.

### Evaluate an agent that calls a model

An agent with `needsModel` calls a model through the [model proxy](#reach-the-model). Put the API key in `.env` at the repository root. Git ignores the file.

```sh
ANTHROPIC_API_KEY=<key>
```

Then run a pilot with a small budget:

```sh
pnpm evorca evaluate --benchmark=openrca --scenario=telecom --agent=<agent> --rows=0,7,21 --budget-usd=5
```

The command prints the model, the effort, and the budgets. Each task line adds what the task spent and what the run has spent so far. The last line gives the run's total:

```text
Model claude-sonnet-5, effort high, $5 for the run, $2 per task, via https://api.anthropic.com
Run 20261117T121537Z-<agent>, 2 tasks at a time.

telecom: 3 tasks, run folder data/runs/openrca/telecom/20261117T121537Z-<agent>
telecom 1/3 task_1 answered 84.12 s, $0.4120, run $0.4120

The run has spent $1.2345 of the $5 budget on 57 model requests.
```

The proxy prices each response from its `usage`, with the model's prices in `src/models.ts`. They record their table, its source, and the date it was checked. Cache writes of five minutes and of one hour have their own prices. The summary of each scenario gives the share of input tokens that the cache served.

The proxy checks both budgets before it forwards a request. Once the task has spent `--task-budget-usd`, or the run has spent `--budget-usd`, the proxy answers each request of the task with HTTP 403 and the error type `evorca_budget_exhausted`. The agent should then write its best answer. The run's budget covers every scenario of the run, even on a resume of only some of them.

The proxy forwards a task's requests one at a time, so each check counts the cost of every earlier response. The cost of a response is known only after it arrives, so a task can pass its budget by one request, and the run by one request per running task.

Once the run's budget is spent, each task that has not started gets the outcome `budget-exhausted`. So does a running task that the run's budget denies a request. Which running tasks the run's budget cuts short depends on timing, so their answers are not scored. A resume with a larger `--budget-usd` runs them again. A task that spends its own `--task-budget-usd` keeps its answer, because that budget is the same for every task.

### Evaluate on Fireworks

The open-weight models run on Fireworks, through its [Messages API](https://docs.fireworks.ai/tools-sdks/anthropic-compatibility), with the same agents. Put the key in `.env` and name the model:

```sh
FIREWORKS_API_KEY=<key>
```

```sh
pnpm evorca evaluate --benchmark=openrca --scenario=telecom --agent=react --rows=0,1 --jobs=1 --model=accounts/fireworks/models/kimi-k3p1-pro --budget-usd=2
```

Fireworks takes the agents' requests with a few changes. `run.json` lists them in `model.adaptation`, so a reader knows how a run's conditions differ from a run of Claude:

- The agents price only `claude-sonnet-5`, so a task's container gets `EVORCA_MODEL=claude-sonnet-5`, and the proxy sends the run's model in its place. The agent's own cost estimate in `summary.json`, and the point at which it wraps up for its budget, use the prices of Claude Sonnet 5. The proxy's budgets and `run.json` use the model's own prices.
- Fireworks takes only custom tools, so the proxy sends `bash_20250124` as a custom `bash` tool with an input schema of `command` and `restart`. It denies the text editor and memory tools.
- Fireworks caches prompt prefixes on its own and charges no cache writes, so `cache_control` has no effect and the cache writes in `run.json` stay 0. The proxy sends one `x-session-affinity` header per task, so the requests of a task reach the same cache.
- Fireworks turns `output_config.effort` into its own reasoning effort. Its thinking blocks have an empty signature, and the agent sends them back as they are.

The prices come from [Fireworks' pricing page](https://fireworks.ai/pricing), and those of `deepseek-v4p1-flash-1214`, which the page does not list yet, from [its model page](https://app.fireworks.ai/models/fireworks/deepseek-v4p1-flash-1214). Fireworks limits the tokens per minute of each model and account, and it raises the limit as the account uses it. The proxy retries a 429 or a 503 as it does for the Anthropic API.

### Evaluate an agent on RCAEval

For `rcaeval`, a task is one case of a scenario. Its row is its place among the scenario's 90 cases in case id order, and `run.json` names it by its `case`. The agent reads the case at `/task.json` and the case's telemetry at `/data`, and it answers with a ranking of the candidate services. The `random` agent answers OpenRCA tasks only, so run an agent that calls a model. You need the scenario's cases from [`evorca fetch`](#fetch-a-scenario) and [uv](https://docs.astral.sh/uv/), which creates the evaluator's Python environment in `.cache/rcaeval/` on the first run:

```sh
pnpm evorca evaluate --benchmark=rcaeval --scenario=re2-ob --agent=dspy-react --rows=re2-ob:0,45 --budget-usd=4.5
```

RCAEval's own evaluator, `rcaeval-agent evaluate`, scores the cases of the run and counts a case without an answer as a miss. The summary is the evaluator's own AC@1, AC@3, AC@5, and Avg@5 over the run's cases and over the cases of each fault. A case's fault is part of its answer, so a task gets its fault from the evaluator, after the run:

```text
re2-ob: 2 tasks, run folder data/runs/rcaeval/re2-ob/20261215T071933Z-dspy-react
re2-ob 1/2 re2-ob-02faf42f answered 295.42 s, $0.5753, run $0.5753
re2-ob 2/2 re2-ob-7591c524 answered 125.15 s, $0.3508, run $0.9261

re2-ob: 2 answered
  cpu        0 tasks  AC@1   0.00%  AC@3   0.00%  AC@5   0.00%  Avg@5   0.00%
  mem        0 tasks  AC@1   0.00%  AC@3   0.00%  AC@5   0.00%  Avg@5   0.00%
  disk       0 tasks  AC@1   0.00%  AC@3   0.00%  AC@5   0.00%  Avg@5   0.00%
  socket     1 tasks  AC@1 100.00%  AC@3 100.00%  AC@5 100.00%  Avg@5 100.00%
  delay      0 tasks  AC@1   0.00%  AC@3   0.00%  AC@5   0.00%  Avg@5   0.00%
  loss       1 tasks  AC@1 100.00%  AC@3 100.00%  AC@5 100.00%  Avg@5 100.00%
  total      2 tasks  AC@1 100.00%  AC@3 100.00%  AC@5 100.00%  Avg@5 100.00%
  model   75 requests, $0.9261, 91% of input from the cache

The run has spent $0.9261 of the $4.5 budget on 75 model requests.
```

### Resume a run

To stop a run, press ctrl+c. The command starts no more tasks and removes the run's containers. It waits for the model requests in flight, so the run records their cost. It records each task that was running with the outcome `stopped` and what its `requests.jsonl` says it spent, so the totals in `run.json` match the request logs at once. Then it removes the run's networks and prints the command that resumes the run. Press ctrl+c again to stop at once. A second ctrl+c within one second of the first counts as the first, because pnpm passes the first on to the command a second time. In the full-screen view, ctrl+c does the same: the first stops the run, and the view shows the stop until the run has stopped. The second closes the view and then stops at once. A run that stopped exits with code 130, and pnpm then prints `ELIFECYCLE  Command failed with exit code 130.` A run that a second ctrl+c stopped at once exits with code 0 under `pnpm evorca`, because pnpm counts a command that SIGINT ended as done.

```sh
pnpm evorca evaluate --benchmark=openrca --resume=20261117T121537Z-random
```

The resumed run skips each task that has an outcome in `run.json`, except `budget-exhausted` and `stopped`. It runs the other tasks again from the start, so it first deletes their folders. What a deleted task spent on the model stays in `run.json` under `abandoned` and counts toward the budget. The proxy records a request's cost when the response arrives. So a run that is killed, or stopped with a second ctrl+c, has no recorded cost for its requests in flight. A killed run also records no `stopped` tasks, so its `run.json` lacks what its running tasks spent until the resume reads their `requests.jsonl`. The command removes containers and networks that a killed run left behind.

It refuses to resume if the agent's folder, its entry in the `agents` table, `EVORCA_SEED`, `--rows`, or the model settings differ from the run's. The model settings are `--model`, `--effort`, `--task-budget-usd`, `EVORCA_UPSTREAM_URL`, the model's prices, and the changes that the proxy makes for the model. To finish a run that spent its budget, resume it with a larger `--budget-usd`.

### Repeat a run

Claude Sonnet 5 has no temperature setting, so one run of a model agent is one sample of its accuracy. To report a mean and a spread, make several runs with `--runs`:

```sh
pnpm evorca evaluate --benchmark=openrca --scenario=telecom --agent=react --runs=5
```

The command makes five complete runs, one after another, with the same settings. `--jobs` still sets how many tasks of a run go at once, and each run has its own `--budget-usd`. The runs form a series. Run `k` of series `<id>` has the run ID `<id>-<k>` and the seed of run 1 plus `k - 1`. So `EVORCA_SEED=7` gives the seeds 7 to 11, and the same command with the same seed repeats every run. Without `EVORCA_SEED`, the command picks the first seed and prints it. Each `run.json` records its `seed` and its place in the `series`. Each task line starts with the run, such as `run 2/5 telecom 3/51 task_2 answered 84.12 s`.

Each run must keep the settings of the other runs of its series. If the agent's folder changes while a series runs, the next run does not start, and the command names the setting that differs.

To finish a series that stopped, resume any of its runs. The command prints the command to use when the series starts, and again when ctrl+c stops it:

```sh
pnpm evorca evaluate --benchmark=openrca --resume=20261118T062557Z-react-1
```

The resume skips each finished run. It resumes the unfinished run from its last finished task, as for a single run, and then starts each run that has not started. It works the same after ctrl+c, a crash, or a killed process. If you set `EVORCA_SEED` for the resume, set it to the first seed of the series, as when the series started.

After the last run, the command prints a summary of the series and the command that prints it again. For `random` with `EVORCA_SEED=7` and `--runs=3`:

```text
telecom: 3 runs of random

| Accuracy (%)   | Tasks |  Mean |   SD |   Min |   Max |
| -------------- | ----: | ----: | ---: | ----: | ----: |
| easy strict    |    24 | 16.67 | 4.17 | 12.50 | 20.83 |
| easy partial   |    24 | 16.67 | 4.17 | 12.50 | 20.83 |
| middle strict  |    18 |  0.00 | 0.00 |  0.00 |  0.00 |
| middle partial |    18 |  6.48 | 3.21 |  2.78 |  8.33 |
| hard strict    |     9 |  0.00 | 0.00 |  0.00 |  0.00 |
| hard partial   |     9 | 11.00 | 3.67 |  7.33 | 14.67 |
| total strict   |    51 |  7.84 | 1.96 |  5.88 |  9.80 |
| total partial  |    51 | 12.07 | 2.85 |  8.80 | 14.04 |

| Run                       | Seed | Strict (%) | Partial (%) | Requests | Cost (USD) | Wall time |
| ------------------------- | ---: | ---------: | ----------: | -------: | ---------: | --------: |
| 20261118T062557Z-random-1 |    7 |       5.88 |        8.80 |        - |          - |   0:00:09 |
| 20261118T062557Z-random-2 |    8 |       7.84 |       13.37 |        - |          - |   0:00:07 |
| 20261118T062557Z-random-3 |    9 |       9.80 |       14.04 |        - |          - |   0:00:07 |
| Mean                      |      |            |             |        - |          - |   0:00:08 |
| Total                     |      |            |             |        - |          - |   0:00:23 |
```

The first table gives the mean, the sample standard deviation, the minimum, and the maximum of each accuracy over the runs, in percent. The second gives each run's seed, total accuracy, model requests, cost in US dollars, and wall time, then their mean and total. A run of several scenarios runs them one after another, so a scenario's wall time starts at the end of the scenario before it, or at the run's start for the first. The cost of a run includes what its stopped sessions spent, as `run.json` counts it. A wall time marked `*` belongs to a resumed run, so it includes the time between the run's sessions. The tables are Markdown, so they read in a terminal and paste into a document.

To print the summary of finished runs again, name their run IDs:

```sh
pnpm evorca report --benchmark=openrca --scenario=telecom 20261118T062557Z-react-1 20261118T062557Z-react-2
```

`evorca report` reads only `run.json` and `scores.json`, and never scores again. It leaves out each run that a resume would continue, and names it. That includes a run with `budget-exhausted` tasks, which a resume with a larger `--budget-usd` finishes. It also names each run that does not cover a scenario. If no run of a scenario is finished, it says so, prints the other scenarios, and exits with code 1. It refuses runs whose agent, skills phase, rows, or model settings differ, and names each setting that differs. The seed may differ, and the runs may come from several series or from single runs. So to add five runs to the series of seeds 7 to 11, run `--runs=5` with `EVORCA_SEED=12`, then report all ten.

### Read a run

Each run of a scenario lands in `data/runs/<benchmark>/<scenario>/<run ID>/`. The run ID is the start time in UTC and the agent's name, such as `20261117T121537Z-random`. A run of several scenarios uses one run ID for all of them:

```text
<run ID>/
  run.json         what ran, and the outcome and time of each task
  predictions.csv  the answers, in the file that the evaluator scores, predictions.jsonl for rcaeval
  scores.json      the evaluator's score of each task and the accuracy per group
  tasks/<row>/
    task.json      the task as the agent read it
    out/           what the agent wrote, such as prediction.json
    log.txt        the container's stdout and stderr
    requests.jsonl each model request of the task, if the agent calls a model
```

The command writes `run.json` before the first task and again after each task. It writes a new file and renames it into place, so `run.json` is always whole. `run.json` holds:

- `runId`, `benchmark`, and `scenario`.
- `series`, only for a run of a `--runs` series: the series `id`, the number of this `run`, and the number of `runs`.
- `agent`: the `name`, `seesCandidates`, `needsTelemetry`, `needsModel`, `timeoutSeconds`, `resources`, the `image` tag, and the `imageId`.
- `seed`.
- `rows`: the rows of the run, or `null` for every row.
- `model`: the model `id`, the `effort`, the `taskBudgetUsd`, the `upstreamUrl`, and the `prices`, or `null` for an agent that calls no model. `prices` names the price `table`, its `source`, and the date it was `checkedAt`, and gives `usdPerMTok` for each kind of token. For a model on Fireworks, `adaptation` gives the `agentModel`, the name that the agent calls the model by, and the `changes` that the proxy and Fireworks make to the agent's requests.
- `budgetUsd`: the run's budget, or `null`.
- `jobs`: how many tasks ran at once.
- `git`: the `commit` and whether the checkout was `dirty`, with uncommitted changes.
- `versions`: Node, and the Docker client and daemon.
- `pinnedInputs`: for `openrca`, the OpenRCA commit, the Drive archives, and the SHA-256 of each answer key, and for `rcaeval`, the dataset on Hugging Face and its revision.
- `startedAt`, in UTC.
- `resumes`: the `startedAt`, `git`, and `versions` of each later session of the run.
- `endedAt`, in UTC, or `null` until the run is scored.
- `tasks`: the `row`, the `taskIndex` for `openrca` or the `case` for `rcaeval`, and the `outcome`, `exitCode`, `seconds`, and `usage` of each task, in row order.
- `abandoned`: the `row` and `usage` of each task that a stopped session started and a resumed session deleted.
- `usage`: the usage of the whole run, `abandoned` included.

A `usage` is `null` for an agent that calls no model. Otherwise it counts the `requests` that the proxy forwarded, the `upstreamErrors` among them, the `retries` among them, and the `deniedRequests`. It says whether a budget denied a request, in `budgetExhausted`, and how long the API took, in `modelSeconds`. It sums the `inputTokens`, `outputTokens`, `cacheCreation5mInputTokens`, `cacheCreation1hInputTokens`, and `cacheReadInputTokens`, and gives the `costUsd`.

Each line of `requests.jsonl` is one request. A forwarded request has the time `at`, the HTTP `status`, the `seconds` it took, the API's `requestId`, the `error` type or `null`, the `tokens`, and the `costUsd`. A request that the proxy forwarded again after a failure also has `retry`, the number of the retry from 1. A denied request has `at`, `status`, and `error`. The file holds no prompt, no response, and no key.

### Compare the tool use of runs

`evorca drift` shows how each run used its tools, how far that drifts from a set of baseline runs, and how much of its log analysis went through LogLead. It reads only `run.json`, `scores.json`, and each task's `trajectory.jsonl`, never the telemetry, and never scores again. Unlike `evorca report`, it compares runs whose agents and settings differ. `--baseline` names a baseline run and can repeat. The other run IDs are the runs to compare, and a run may be in both sets. For each scenario that the runs cover, it prints three Markdown tables:

- One row per run: the agent, the tasks, the mean of each of the benchmark's metrics, the mean steps per task, and the model seconds, the input tokens (cache writes and reads included), the output tokens, and the cost, summed over the tasks. Then the drift of its tool mix from the baseline runs other than itself, as the mean and the maximum, and its log steps and compliance, pooled over its tasks with logs. A run marked `*` is a baseline run.
- One row per run with its tool mix, the share of each kind of tool call.
- One row per task with the same columns, except the drift.

The line above the tables gives the noise floor: the mean and the maximum drift between two baseline runs, over all pairs. A run whose drift stays within it moves no more than repeated baseline runs do.

#### Tool mix and drift

The tool mix counts the tool calls of each task's investigation that ran: a call that the agent refused, the `submit_answer` call, and the calls of the reflection are left out. Each call counts once, as one kind:

- A LogLead tool counts as `loglead:<tool>`.
- A bash command is read with sh-syntax, mvdan/sh's shell parser, and counts as the first of these kinds that one of its commands has: `skill`, a script in `/skills`; `log-root`, the `loglead` agent's `/agent/log_root.py` or `/agent/rcaeval_log_root.py`; `python+duckdb`, `python+pandas`, or `python`, Python whose code imports DuckDB, pandas, or neither; `duckdb`; `grep`, such as `grep` or `rg`; `awk/sed`; `read`, such as `cat`, `head`, or `tail` with a file; `list`, such as `ls`, `find`, or `du`; `text`, such as `sort`, `cut`, `wc`, or `head` in a pipe; `write`, such as `cat > file <<EOF`, `mkdir`, or `cp`; and `other`. `cd`, `echo`, and the like do not count, and a command that the parser cannot read is `unparsed`. Wrappers such as `timeout` and `nice` are skipped, and `sh -c` is read as the command it runs.

The drift of a run from another is the Jensen-Shannon divergence of their tool mixes in bits, from 0 for the same mix to 1 for mixes that share no kind. Each run's mix pools the calls of all its tasks.

#### LogLead compliance

A log step is a tool call of the investigation that reads the system's logs:

- `LogLead`: a LogLead tool other than `list_log_roots`, `close_log_root`, `list_mask_patterns`, `register_mask_pattern`, and `set_folder_names`, which never read a log line.
- `Bash`: a bash call with a command that reads a log file itself. A reader is `cat`, `head`, `tail`, the `grep` family, `awk`, `sed`, `sort`, `cut`, `wc`, `jq`, `duckdb`, and the like, whose operands or input redirection name a log path. Python counts when its code, the code of the script that it runs, or its arguments name a log path.
- `Code`: a bash call whose Python code, or the source of the script that it runs, imports the LogLead library. It counts here whatever else it reads.
- `Unknown`: a bash call that runs a script whose source the trajectory does not hold, without a log path among its arguments, or that the parser cannot read.

A log path is a path that names a log file of the telemetry or a folder of logs written for LogLead:

- for `openrca`, a path with a `log` folder, such as `/data/2021_03_04/log/log_service.csv`, or the name `log_service.csv` or `log_proxy.csv`;
- for `rcaeval`, `logs.parquet`;
- for both, the `--out` folder of a run of the log-root scripts, and the `path` or `out_dir` of a LogLead call, and any path under them.

Relative paths are resolved against the folder of the last `cd`. A script's source is known when the task wrote it with a heredoc, such as `cat > /tmp/a.py <<'EOF'`, or when it is a skill whose source a tool event of the task records. The log-root scripts read logs to write them for LogLead, and listing or sizing a log file reads no line, so neither is a log step.

The compliance of a task is LogLead / (LogLead + Bash). `Code` and `Unknown` are counted and shown, and they stay out of the share. A task without logs shows `n/a (no logs)`: OpenRCA's `telecom` has no log files, as the pinned telemetry of `@evorca/openrca` lists, and an RCAEval case has logs when its instruction lists `logs.parquet`. A task with logs and no log step shows `-`. The compliance of a run pools the log steps of its tasks with logs.

The rule reads what a command names, not what it does with it. It misses a read of logs whose path the command does not name, such as `find /tmp/logs | xargs grep ERROR` or a path built at run time, which makes `Bash` too low. It counts code that names a log path but reads only its schema, such as DuckDB's `DESCRIBE` of `logs.parquet`, which makes `Bash` too high.

### Watch a run

`evorca watch` shows a run full screen, in the grays of the shell, while `evorca evaluate` runs it. Open a second terminal at the repository root and run:

```sh
pnpm evorca watch --benchmark=openrca --scenario=telecom
```

Without a run ID, the view follows the newest run of the scenario. When a run of a `--runs` series ends, the view moves to the next run as soon as its folder appears. It then shows the live task of that run. With a run ID, it shows only that run, finished or not. For a run ID that no run in those folders has, it prints the newest runs there and exits with code 1. Of a run that covers several scenarios, it shows the scenario with running tasks. It needs a terminal, and it exits with code 1 without one.

The header gives the run of the series, the scenario, the run ID, the model and its effort, the tasks done of the run's tasks, the count of each outcome, what the run has spent against its budget unless its agent calls no model, and the elapsed time, or the time since the last resume. While tasks remain, it estimates the time left from the mean time of a finished task and the number of tasks at a time. It shows the mean of each metric of the benchmark, the strict and partial accuracy for `openrca` and AC@1, AC@3, AC@5, and Avg@5 for `rcaeval`, only once the run is scored.

Under the header, each task of the run is a dot. A dark dot waits, a blinking dot runs, a lit dot has an answer, and `×` is any other outcome. A highlight marks the task on screen. The line under the dots gives that task's row, its kind, its outcome or state, its time, and its cost.

The feed below shows the task's trajectory as a log, one entry per line with the local time:

- `task`, the instruction.
- `turn`, each model response with its number, its time, and its cost.
- `think`, the summary of the model's thinking.
- `agent`, the text of a response.
- `$`, each command, and under it the output that the agent sees, or `running…` until the command ends. A command that never got its output, such as one cut off by the task's timeout, shows `no result`. Output longer than seven lines folds to six.
- `answer`, the root causes that the agent submitted.
- `note`, each message from the agent's loop, such as a request to answer now, and each API error.

At first the feed shows the live task: the running task on the lowest row, or else the last task done. It follows the feed as it grows. These keys move around:

| Key                           | Action                                         |
| ----------------------------- | ---------------------------------------------- |
| ↑ ↓, Page Up, Page Down, Home | Scroll the feed. Scrolling up pauses the tail. |
| End                           | Scroll to the end and follow the feed again.   |
| o                             | Show all the output, or fold it again.         |
| ← →                           | Show the previous or next task that started.   |
| Tab                           | Show the next running task.                    |
| f                             | Show the live task again.                      |
| q, ctrl+c                     | Quit. The run goes on.                         |

On a small terminal the view shows less: the footer goes under 20 rows, and the keys and the dots under 16 rows, and a narrow task line drops its time and cost.

`evorca watch` reads the folder of the run once a second and never writes to it. It reads each growing file from where the last read stopped, and it waits for the end of a line that the agent is still writing. A task is running from when its folder appears until `run.json` records its outcome, so a task of a run that crashed shows as running. To count the tasks of a run that covers every row, it reads the tasks from the benchmark's data, such as `query.csv` without its scoring points.

## Optimize the skill library

`evorca optimize` improves the library of an agent that keeps skills, such as [`skills`](../../agents/skills/README.md), with a method, on the train and validation tasks of a benchmark's split, and then tests the result on the test tasks:

```sh
pnpm evorca optimize --benchmark=openrca --scenario=telecom --agent=skills --method=meta-harness \
  --budget-usd=150 --max-metric-calls=400 --test-budget-usd=80
```

The method learns from the train tasks and chooses on the validation tasks. It never sees a test task. The benchmark must have a split, as `openrca` and `rcaeval` have. `--rows` keeps only some rows of each scenario, each in its own part, so `--rows=0,1,2,16,17,18,22,23,24` on `telecom` gives a pilot with three tasks in each part.

The command evaluates every candidate library with a frozen `evorca evaluate` run of the agent, one run per batch of tasks of a candidate, in Docker, behind the model proxy, with a budget. The runs land in `data/runs/<benchmark>/<scenario>/`, like any other run, and run `--jobs` tasks at a time, 2 by default and at most 4. A frozen run can run several tasks at once, because no task changes the library. Each library lands in `data/runs/<benchmark>/<scenario>/00000000T000000Z-library-<hash>/skills/`, named by the SHA-256 of its files, which is what `--skills-from` reads.

Three budgets are required. `--budget-usd` caps the optimizing phase: the evaluations on train and validation tasks, and the method's own model calls. `--max-metric-calls` caps the train and validation tasks that the optimizing phase runs. A result already on disk costs neither. `--test-budget-usd` caps the test phase. `--task-budget-usd`, `--model`, and `--effort` work as for `evorca evaluate`.

When the method is done, or the optimizing phase's budget runs out, the command tests the seed library, `LESSONS.md` that says there are no lessons yet, and the best candidate. The best candidate has the highest mean of the benchmark's metric, the partial score for `openrca` and Avg@5 for `rcaeval`, over the validation tasks, the seed included, and the lower ID wins a tie. Each runs on the test tasks `--test-runs` times, 3 by default, one run at a time. The command prints the mean of each run, the cost of each phase, and, for each of the two, the `evorca report` command that prints the table of its runs.

Each model call of a method goes through a model proxy of its own, with the model, the effort, and the prices of the evaluations, and counts toward `--budget-usd`. Its requests go to `requests.jsonl` in the proposal's folder. The calls use prompt caching: the instructions that stay the same go first, with a cache breakpoint, and in a conversation a second breakpoint caches everything before the newest turn. The evaluations run one candidate's tasks back to back.

To stop, press ctrl+c. The command stops the evaluation that is running as `evorca evaluate` does, and prints the command that resumes it:

```sh
pnpm evorca optimize --benchmark=openrca --resume=20261215T101500Z-meta-harness
```

The resume first finishes the evaluation that was running, by resuming its run. It never runs a task again for a candidate that has a result on it, and a method that asks for one gets the result on disk. A proposal that was running when the command stopped counts what its `requests.jsonl` says it spent, and the method proposes again. A resume takes `--budget-usd`, `--max-metric-calls`, `--test-budget-usd`, and `--jobs`, and keeps every other setting. If a budget stopped the optimizing phase and no test has started, raising that budget resumes the optimizing phase. To finish a test that spent its budget, resume with a larger `--test-budget-usd`. The command refuses to resume if the agent's image changed.

`--seed-from=<optimization ID>` reuses the seed's finished evaluations from an earlier optimization of the same split, with the same agent image and model settings. Every evaluation in `optimization.json` names its run, so a command that reads runs, such as `evorca report`, can take the test runs of the seed and of the best candidate. So two methods compare against one set of seed runs, paid once.

Before it spends anything, the command exits with code 1 if `--method` or a budget is missing, if the benchmark has no split, if a part of the split has no tasks, if the data is missing, if there is no API key, or if Docker does not answer. It stops with an error if the seed's first evaluation answers none of its tasks, each ending with `nonzero-exit` or `invalid-prediction`, because then the agent cannot read the benchmark's tasks.

### GEPA

`--method=gepa` runs `gepa.optimize` of [GEPA](https://arxiv.org/abs/2507.19457) 0.1.4, the library itself, with `LESSONS.md` as the one text that it evolves. `gepa/uv.lock` pins it, and the first run creates its Python environment in `.cache/gepa/venv/`, so you need [uv](https://docs.astral.sh/uv/) and network access to pypi.org. The command answers each evaluation and each reflection that GEPA asks for. GEPA keeps its state in `method/gepa/`, so a resume continues its loop, and the command serves again each evaluation that GEPA repeats.

GEPA's settings are the defaults of `gepa.optimize`: Pareto selection of a parent over the validation tasks, minibatches of 3 train tasks in epoch-shuffled order, no merge, a child accepted only if it beats its parent on the minibatch, and the default reflection prompt. A reflection may spend $1. It sees, for each task of the minibatch, the instruction, the agent's commands and last words, its answer, its score, and the benchmark's feedback, which names the true root cause. GEPA stops before an iteration once fewer than 3 metric calls or no US dollars are left.

It differs from the paper in these ways:

- The reflection model is the run's model, not a separate one.
- Each reflection prompt goes in two blocks, the current text with a cache breakpoint and the rest, so reflections on the same parent read the first block from the cache. The text is GEPA's own.
- The budget counts each train or validation task that ran, not each one that GEPA asked for: a result on disk costs nothing.

### Meta-Harness

`--method=meta-harness` follows Algorithm 1 of [Meta-Harness](https://arxiv.org/abs/2603.28052), with the library as the harness. It evaluates the seed on the train and validation tasks. Then, in each of `--iterations` iterations, 10 by default, a proposer reads a workspace with the library, the scores, and the execution traces of every earlier candidate, and writes a new library. A library that passes the interface check runs on the train and validation tasks, in one run, and joins the history. The proposer chooses which candidates to build on, because the paper imposes no rule for that.

The proposer is the run's model in a tool loop of the command, with tools that list, read, and search the workspace and write only in `new/`, and a `finish` tool. A proposal may make up to 80 model calls and spend `--proposal-budget-usd`, 5 by default. The workspace, `method/` in the optimization's folder, holds `history/candidate-<NNN>/` for each candidate that ran on every train task: its `library/`, its `scores.json`, and a folder for each train task with the agent's `task.json`, `prediction.json`, `trajectory.jsonl`, and `summary.json`, and the benchmark's `feedback.json`. It holds no validation or test task. The interface check refuses a library without files, with more than 50 files, a file over 64 KiB, more than 256 KiB in all, a path that is not a plain relative path, or the files of an earlier candidate.

It differs from the paper in these ways:

- The proposer is the run's model in a tool loop with file tools, not Claude Code with Opus 4.6. It cannot run code, so it cannot test a script.
- The proposer sees the train tasks only, and the best candidate is chosen on the validation tasks. The paper's proposer sees the search set that it is scored on.
- One proposal per iteration. The paper proposes two or more.
- One objective, the benchmark's metric. The paper keeps a Pareto front of accuracy and context tokens.
- One seed, the empty library.

### Read an optimization

Each optimization lands in `data/optimizations/<benchmark>/<optimization ID>/`. The ID is the start time in UTC and the method, such as `20261215T101500Z-meta-harness`:

```text
<optimization ID>/
  optimization.json   the record
  proposals/<NNN>/
    requests.jsonl    each model request of the proposal
    transcript.jsonl  the proposer's responses and tool calls, for meta-harness
  method/             the method's own files, such as the Meta-Harness workspace
```

The command rewrites `optimization.json` after every step, in the way of `run.json`. It holds:

- `id`, `method`, and the method's `options`.
- `benchmark`, `scenarios`, the `metric` that the method maximizes, and the `split`: the train, validation, and test rows of each scenario.
- `agent`: the `name`, the `image` tag, and the `imageId`.
- `model`: the `id`, the `effort`, the `taskBudgetUsd`, the `upstreamUrl`, and the `prices`, with the `priceTable`.
- `jobs`, `testRepeats`, the `budgets`, the `seed` of every evaluation, `git`, `startedAt`, and `resumes`.
- `phase`, `optimizing`, `testing`, or `done`, and `stop`, why the optimizing phase stopped: `method`, `usd`, or `metric-calls`.
- `candidates`: the `id`, the `hash` of its files, the `library` folder's run ID, the `parents`, the `proposal` that wrote it, and the `files`.
- `evaluations`: the `candidate`, the `purpose`, `search` or `test`, the test `repeat`, the `items`, the `runId`, the `results`, the `usage`, and `reusedFrom`, the optimization that ran an evaluation which `--seed-from` reused, which costs this one nothing, or `null`. A result has the task's `scenario` and `row`, its `outcome`, its `metrics`, its `costUsd`, and its `runId`. `results` is `null` until every task of the run has an outcome that no budget caused.
- `proposals`: the `status`, `running`, `ended`, or `abandoned`, the `parents`, the `text` of the answer, the proposed `files`, the `problems` that kept them from running, the `log` folder, and the `usage`.
- `events`: the method's own log.
- `best`: the best candidate so far.
- `usage`: the usage of each phase, `search`, `proposals`, and `test`, with `cacheReadShare`, the share of input tokens that the prompt cache served. `inputTokens` counts the input that no cache served.
- `endedAt`, or `null` until the test is done.

## Run an agent in a container

Each agent has a folder, `agents/<name>/` at the repository root, with a `Dockerfile`, and an entry in the `agents` table in `src/agents.ts`:

| Field            | Meaning                                                                          |
| ---------------- | -------------------------------------------------------------------------------- |
| `seesCandidates` | `/task.json` lists the task's candidates, such as the components and reasons.    |
| `needsTelemetry` | The container gets the task's telemetry at `/data`.                              |
| `needsModel`     | The container calls a model through the [model proxy](#reach-the-model).         |
| `timeoutSeconds` | `evorca evaluate` kills the container of a task that runs longer than this time. |
| `resources`      | The container's `memoryMiB`, `tmpMiB` for `/tmp`, `cpus`, and `pids`.            |
| `jobs`           | How many tasks run at once without `--jobs`.                                     |
| `keepsSkills`    | Optional. The tasks of a scenario in a run share a writable folder at `/skills`. |
| `folder`         | Optional. The agent's folder under `agents/`, if it is not the agent's name.     |

RCA-Agent sees the candidates, so an agent with `seesCandidates` answers under the same conditions. The [`@evorca/openrca` README](../openrca/README.md#show-an-agent-the-candidates) explains the choice.

`evorca evaluate` tags the agent's image `evorca-agent-<folder>:<folder hash>`, so two agents with one folder share an image. The hash covers every file in the folder outside `node_modules`, so a change to a file builds a new image. The containers run the image by its ID, which `run.json` records.

The container of a task sees:

- `/task.json`, read-only, with the `scenario`, the `row`, the `taskIndex`, the `instruction`, and, if the agent sees candidates, the `candidates` with their `components` and `reasons`. It never holds the scoring points. For `rcaeval`, it holds `"benchmark": "rcaeval"`, the `scenario`, the `case`, the `instruction`, and the `candidates` as `{"services": [...]}`, and never the root cause or its fault.
- `/out`, writable. The agent writes its answer to `/out/prediction.json` as OpenRCA prediction JSON, such as `{"1": {"root cause occurrence datetime": "2020-04-11 00:05:00", "root cause component": "docker_003", "root cause reason": "CPU fault"}}`. For `rcaeval`, the answer is a ranking of services, the most likely root cause first, such as `{"ranking": ["cartservice", "redis"]}`.
- `/data`, read-only, only if the agent needs telemetry. It is the folder of the task's telemetry, which for `openrca` is `data/benchmarks/openrca/<scenario>/telemetry/`. The container never sees `query.csv` or `record.csv`, which hold the answers. For `rcaeval`, it is the case's folder, `data/benchmarks/rcaeval/<scenario>/<case>/`, whose files name no answer.
- `/tmp`, a folder in memory of `tmpMiB`. Its files count toward the container's memory.
- `/feedback`, read-only, only in a `learning` run of an agent that keeps skills. Once the task's `prediction.json` exists, the runner writes `feedback.json` there with the benchmark's feedback on the task, which for `openrca` is `{"scoringPoints": "<the task's scoring points>"}` and for `rcaeval` the root cause of the case, such as `{"service": "cartservice", "fault": "cpu"}`.
- `/skills`, only if the agent keeps skills, writable unless the run is `frozen`. It is the folder `skills/` in the run's folder of the scenario, so each task finds what the tasks before it saved. Such an agent runs one task at a time, in row order, and `evorca evaluate` refuses a larger `--jobs`. A resume keeps the folder.
- `EVORCA_SEED`, the seed of the run, and `EVORCA_TASK_TIMEOUT_SECONDS`, the agent's `timeoutSeconds`.
- If the agent needs a model, `ANTHROPIC_BASE_URL`, the URL of the model proxy, and `ANTHROPIC_API_KEY`, a token that the proxy accepts only while the task runs. The token is never the real API key. `EVORCA_MODEL` and `EVORCA_EFFORT` name the run's model and effort, and `EVORCA_TASK_BUDGET_USD` gives the task's budget. For a model on Fireworks, `EVORCA_MODEL` is `claude-sonnet-5`, the name that the agents call it by.

An agent without `needsModel` gets no network. Every container has a read-only root file system. It runs as user `65534:65534` with no Linux capabilities and `no-new-privileges`, and it gets the memory, CPUs, and processes of the agent's `resources`. The `random` agent gets 1024 MiB of memory, a 64 MiB `/tmp`, one CPU, and at most 128 processes, and it runs one task at a time. The `react` agent gets 3072 MiB, a 1024 MiB `/tmp`, two CPUs, and 256 processes for an hour, and it runs two tasks at a time, so their 6 GiB fit in a Docker machine of 8 GB. The `loglead` and `dspy-react` agents get the same as `react`, and so do `skills` and `loglead-skills`, which run one task at a time. Each container carries the label `evorca.run=<run ID>`.

Each task ends with one outcome. Only `answered` scores the agent's answer. Every other outcome scores the empty prediction `{}`, which scores 0.

| Outcome              | When                                                                         |
| -------------------- | ---------------------------------------------------------------------------- |
| `answered`           | The container exits with code 0, and `/out/prediction.json` is a prediction. |
| `no-prediction`      | The container exits with code 0, and `/out/prediction.json` does not exist.  |
| `invalid-prediction` | The container exits with code 0, and `/out/prediction.json` is not valid.    |
| `nonzero-exit`       | The container exits with another code.                                       |
| `timeout`            | `evorca evaluate` kills the container at the agent's timeout.                |
| `budget-exhausted`   | The run's model budget ran out before the task started or while it ran.      |
| `stopped`            | ctrl+c or SIGTERM stopped the run while the task ran.                        |

If Docker cannot start a container, `docker run` exits with code 125, and `evorca evaluate` stops and prints the container's log.

### Reach the model

An agent with `needsModel` reaches one endpoint, the model proxy at `ANTHROPIC_BASE_URL`. The proxy runs inside `evorca evaluate` and listens on the host's 127.0.0.1. One relay container per run, `evorca-<run ID>-relay`, forwards TCP from its port 8080 to the proxy through `host.docker.internal`. Each task gets its own internal Docker network, which holds only the task's container and the relay, by the name `evorca-proxy`. The network has no gateway address. The task's container resolves no other name and reaches no other address, so it cannot reach the internet, the host, or Docker's virtual machine.

The command checks this. It refuses a task network that Docker gave a gateway address. Before the first task, a container on such a network must get an answer from the proxy, find no default route, fail to resolve `api.anthropic.com`, and fail to reach `1.1.1.1:443`. After each task, the relay must still run. Otherwise the run stops, and a resume runs the task again.

This needs Docker Desktop, where `host.docker.internal` reaches the host's 127.0.0.1. On Linux, the check fails before any task.

The proxy forwards only `POST /v1/messages` without streaming, and only with the token of a running task. It takes the token from `x-api-key` or `Authorization: Bearer`. It sends the real API key upstream in place of the token, in `x-api-key` to the Anthropic API and in `Authorization: Bearer` to Fireworks, with the body that it checked, serialized again. It denies any other request with an error in the API's shape, `{"type":"error","error":{"type":"...","message":"..."}}`:

| Status | Type                      | When                                                                                                                                                    |
| ------ | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 401    | `authentication_error`    | The token is not the token of a running task.                                                                                                           |
| 404    | `not_found_error`         | The request is not `POST /v1/messages`.                                                                                                                 |
| 403    | `evorca_budget_exhausted` | The task or the run has spent its budget.                                                                                                               |
| 413    | `request_too_large`       | The body is larger than 32 MiB.                                                                                                                         |
| 429    | `rate_limit_error`        | The task already has 4 requests in flight.                                                                                                              |
| 400    | `invalid_request_error`   | The request asks for streaming, another model, another effort, a beta feature, a server tool, MCP servers, a URL source, or inference outside `global`. |

A request sets its effort in `output_config.effort`. Without it, the request uses the model's default effort, which must then be the run's effort. Server tools, MCP servers, and URL sources would let the API reach the internet for the agent. So the proxy forwards only custom tools and the bash, text editor, and memory tools, which the agent runs itself. Fireworks takes only custom tools, so for Fireworks the proxy forwards custom tools and the bash tool as a custom tool, and it denies the others. The proxy retries a request that the API answers with 429, 500, 502, 503, or 529, or that cannot reach the API, unless the API's `x-should-retry` says otherwise. It retries at most four times. Before each retry it waits as long as `retry-after-ms` or `retry-after` asks, or else about 1, 2, 4, and 8 seconds, and never longer than a minute. It checks both budgets before each retry, and it stops retrying once the task ends. After the last retry, it passes the API's error through with its `retry-after` headers, so the SDK may retry it. The proxy's own errors carry `x-should-retry: false` for a 4xx and `true` for a 5xx, so the SDK retries only a 5xx. The exception is a response that takes longer than 15 minutes. The proxy answers it with 504 `timeout_error` and no retry, because a retry would take as long. Ask for fewer `max_tokens`.
