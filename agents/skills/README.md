# @evorca/agent-skills

The `skills` agent, the [`react`](../react/README.md) baseline with a skill library that it improves itself. It answers OpenRCA and RCAEval tasks. Claude investigates the telemetry in a ReAct loop with a bash tool, and reports the answer with a `submit_answer` tool: the root causes of an OpenRCA task, or a ranking of the candidate services of an RCAEval case. The scripts that it saves in `/skills` persist from one task of a scenario to the next. After each answer, the model sees how the answer is scored, reflects on the investigation, and adds or fixes scripts and lessons there. A run can also use a library from an earlier run without changing it.

On OpenRCA, the loop, the tools, the limits of the investigation, and the domain knowledge are those of `react`. The two agents differ in the library and the reflection, so a difference between their results measures those two. `react` does not answer RCAEval tasks, so there the baseline is this agent with an empty, frozen library.

## Scope

- Answering an OpenRCA task from the telemetry. The model runs shell commands, Python, pandas, and DuckDB over `/data`, and submits one root cause for each failure.
- Answering an RCAEval task from the Parquet files of one case. The model reads them with DuckDB, because the image has no Parquet engine for pandas, and submits a ranking of the candidate services, the most likely root cause first.
- Giving the model the same domain knowledge that RCA-Agent, OpenRCA's published baseline, gives its model. `background.json` holds it, and a script makes it from RCA-Agent's prompts at the pinned OpenRCA commit.
- Keeping a library of skills: scripts that hold a method, such as finding the container with the highest CPU use in a time window. The first message of each task shows the library, and the system prompt asks the model to run a skill that fits before it writes the same code again.
- Reflecting after the answer. In the same conversation, the model gets up to 10 more tool calls to save repeated steps as scripts, fix the skills that failed, and keep `/skills/README.md` and `/skills/LESSONS.md` current.
- Keeping lessons: `/skills/LESSONS.md` holds at most 20 short rules about diagnosing the system, such as how a kind of failure shows in the telemetry. The first message of each task shows its first 6,000 characters, before the list of files.
- Recording each task for analysis. The agent writes every model response and every tool call as it happens, with the part of the task that the call belongs to, and a summary of the steps, the tokens, the cost, and the library before and after the task.

## Non-goals

- Domain hints beyond RCA-Agent's prompt. The prompt is not tuned on the answer keys, and the agent never reads `query.csv` or `record.csv`.
- Domain hints on RCAEval. RCA-Agent's background describes OpenRCA's systems, so an RCAEval task never sees it. Its prompt holds the task's instruction, the candidate services, how to read Parquet, and how the ranking is scored, and nothing about the systems or their telemetry.
- Memory of findings. The reflection asks for methods and forbids recording an issue's answer, its time window, or a conclusion about a component. Tasks that share a failure window ask about the same failure, so a recorded finding could answer a later task. Nothing enforces the rule: check the library of a run before you trust its results.
- Feedback before the answer. While learning, the model sees the task's feedback, which names the true root cause, only after it submitted its answer: OpenRCA's scoring points, or the service and fault of an RCAEval case. A task that learns is therefore a training task for every task after it: measure accuracy on tasks that run with a frozen library, on failure windows that no learning task covered.
- Streaming or context compaction.
- Enforcing the budget. The model proxy refuses requests past the budget. The agent only wraps up before that point.

## Public API

The image runs `node src/main.ts`, as the [container contract](../../packages/cli/README.md#run-an-agent-in-a-container) describes. Node 26 runs the TypeScript files as they are, so the image has no build step.

The container needs:

- `/task.json`, read-only. Without a `benchmark` field it is an OpenRCA task, and the agent uses the `instruction`, the `taskIndex`, and, if present, the `candidates`. With `"benchmark": "rcaeval"` it is an RCAEval task, and the agent uses the `instruction` and `candidates.services`, which it needs.
- `/data`, read-only, the scenario's telemetry for OpenRCA, or the case's folder for RCAEval.
- `/out`, writable.
- `/tmp`, writable, where the bash session starts. Files there count toward the container's memory.
- `/feedback`, read-only, only while learning. The runner writes `feedback.json` there once `/out/prediction.json` exists: `{"scoringPoints": "<text>"}` for OpenRCA, or the case's root cause for RCAEval, such as `{"service": "cartservice", "fault": "cpu"}`. The agent waits up to 20 seconds for it before the reflection.
- `/skills`, writable, the library. `evorca evaluate` mounts the folder `skills/` of the run's folder there for every task of the scenario, and runs one task at a time, in row order: the order of `query.csv` for OpenRCA, and of the case ids for RCAEval.
- A network that reaches the Messages API at `ANTHROPIC_BASE_URL`, with the key in `ANTHROPIC_API_KEY`.

The environment:

| Variable                      | Meaning                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------ |
| `EVORCA_MODEL`                | The model, `claude-sonnet-5` by default. The agent knows the prices of this model.         |
| `EVORCA_EFFORT`               | `low`, `medium`, `high`, `xhigh`, or `max`. The default is `high`.                         |
| `EVORCA_TASK_BUDGET_USD`      | Optional. At 80% of this cost, the agent asks for the answer. At 95%, it reflects no more. |
| `EVORCA_TASK_TIMEOUT_SECONDS` | Optional. At 80% of this time, the agent asks for the answer. At 90%, it reflects no more. |
| `EVORCA_SEED`                 | Recorded in the summary. The model takes no seed, so two runs can answer differently.      |
| `EVORCA_SKILLS_MODE`          | `learning`, the default, or `frozen`. See [Learning and frozen](#learning-and-frozen).     |

The bash session gets the same environment without the `ANTHROPIC_` and `EVORCA_` variables.

The agent writes three files to `/out`:

- `prediction.json`, the answer as OpenRCA prediction JSON, or as `{"ranking": [...]}` for RCAEval. The agent writes it when the model submits a valid answer, before the reflection starts, or, when the task ends without one, the valid part of the last answer that the agent rejected. Without either, the file does not exist.
- `trajectory.jsonl`, one JSON line per event: the task with the system prompt, the tools, and the library's files, each message to the model, each response with its usage and stop reason, each tool call with its `phase`, `investigation` or `reflection`, its input, and its output, and API errors.
- `summary.json`, how the task ended (`stopCause`), whether the answer was submitted, the steps, the token usage, the estimated cost, the model, the effort, and the SHA-256 of the system prompt, the tools, and the reflection message. It also holds `reflection` and `skills`, which the next section describes.

The process exits with 0 whenever the loop ends, with or without an answer. It exits with 1 only if the agent itself fails.

## The library and the reflection

`summary.json` records how each task used and changed the library:

- `skills.usedInInvestigation` counts the commands of the investigation that name `/skills`. It is zero when the model ignored its library.
- `skills.added`, `skills.changed`, and `skills.removed` list the files that differ between the start of the task and its end.
- `skills.before` and `skills.after` list every file of the library with its size and SHA-256.
- `reflection` gives how the reflection ended, its tool calls, its responses, and its cost. It is null if the task ended without a submitted answer. The task's `steps` count only the investigation, and its usage and cost cover both.

The reflection ends when the model ends its turn without a tool call (`done`), after its tenth tool call (`steps`), at 95% of the budget (`budget`), or at 90% of the time (`time`). A refusal, a full output or context, or an API error also ends it (`cut-short`). The submitted answer stands in every case.

The library belongs to one scenario of one run. A resumed run keeps it, so a task that runs again finds what the stopped attempt saved.

## Learning and frozen

`EVORCA_SKILLS_MODE` sets what a task does with the library:

- `learning`: after the answer, the agent reads the feedback from `/feedback/feedback.json`, shows it to the model, and runs the reflection. Without the file, the reflection runs without it.
- `frozen`: the model uses the library and the lessons, and the task has no reflection and no feedback. The library after the task is the library before it.

`evorca evaluate --skills-from=<run ID>` starts a run with a copy of another run's library, and `--skills-mode` sets the mode. The [`@evorca/cli` README](../../packages/cli/README.md) describes both.

## The loop

Each request sends the same system prompt and tools, and appends to the same history, so the prompt cache serves every earlier turn. Thinking is adaptive, and its summaries go to the trajectory.

| Limit                      | Value               | Reason                                                                                   |
| -------------------------- | ------------------- | ---------------------------------------------------------------------------------------- |
| Tool calls                 | 50                  | RCA-Agent runs at most 25 controller steps, and each step can run code twice.            |
| Time per command           | 120 s               | RCA-Agent stops a cell after 60 s on two CPUs, as many as the container has.             |
| Output per command         | 16,000 characters   | Longer output keeps its start and its end.                                               |
| Output tokens per response | 16,000, then 32,000 | A response cut off at the limit is discarded and asked again once with the larger limit. |

After the last tool call of the investigation, at 80% of the budget, or at 80% of the time, the agent refuses commands and asks for the answer. A model that ends its turn without an answer is asked once to submit. A refusal, a full context window, or an API error ends the task. The proxy's `evorca_budget_exhausted` 403 is one such error.

The model proxy ends a request after 15 minutes with a 504, which ends the task as an API error. The agent waits 16 minutes for each response, because the SDK retries a request that it times out, and the proxy may still serve that request. 32,000 output tokens is the most that the SDK, at its planning rate of 128,000 tokens an hour, expects to finish in 15 minutes.

## Update the background

```sh
pnpm --filter @evorca/agent-skills extract-background
```

The script checks out OpenRCA at the pinned commit in `.cache/` and writes `background.json`. It fails if RCA-Agent's prompts changed where it edits them, or if their candidates differ from `@evorca/openrca`. Its module comment lists each edit.

## Dependencies

The image installs pinned versions from two lockfiles, because it builds without the workspace:

- `package-lock.json`, for `npm ci`. Make it again with `npm install --package-lock-only` in a copy of the folder outside the workspace.
- `requirements.txt`, Python packages with hashes. Make it again from `requirements.in` with the `uv pip compile` command at its top.

## Tests

`pnpm test` runs the loop against a local mock of the Messages API, through the real SDK.

`pnpm --filter @evorca/agent-skills smoke` builds the image and runs one task in a container with the runner's restrictions, against the mock on an internal Docker network, over synthetic telemetry. The scripted model saves one skill in the reflection. It needs Docker.
