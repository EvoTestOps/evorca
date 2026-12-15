# @evorca/agent-loglead

The `loglead` agent is the [`react`](../react/README.md) agent with the tools of the [LogLead](https://github.com/EvoTestOps/LogLead) MCP server. It answers OpenRCA and RCAEval tasks. Claude investigates the telemetry in a ReAct loop with a bash tool, analyses the logs with LogLead's tools, and reports the answer with a `submit_answer` tool: the root causes of an OpenRCA task, or a ranking of the candidate services of an RCAEval case. The prompt tells the model to analyse logs with LogLead and not with bash, and the agent records every tool call, so a run shows how far the model followed that instruction.

## Scope

- Everything the `react` agent does: answering an OpenRCA task from the telemetry with shell commands, Python, pandas, and DuckDB, with the domain knowledge of RCA-Agent's prompt, and recording each task for analysis.
- Answering an RCAEval task from the Parquet files of one case, as the [`skills`](../skills/README.md) agent does: the model submits a ranking of the candidate services, the most likely root cause first. The prompt holds the task's instruction, the candidate services, and how the ranking is scored, and none of RCA-Agent's OpenRCA background.
- Offering the model every tool of the LogLead MCP server, each under its own name after `loglead_`, such as `loglead_open_log_root`. The agent starts `loglead-mcp` in the container for each task and talks to it over its standard input and output. The server's own guide to its tools goes in the system prompt.
- Writing the logs in the form LogLead reads. LogLead compares folders of plain log files. OpenRCA keeps a day's logs in CSV files, and `/agent/log_root.py` writes one folder per time slice, with one file per component and log name. RCAEval keeps a case's logs in `logs.parquet`, and `/agent/rcaeval_log_root.py` writes one folder per time slice, with one file per container. The prompt tells the model to run the script of its benchmark first, and, on RCAEval, to open the log root with LogLead's `raw` format, because LogLead's detection fails on the mix of formats there.
- Counting the tool calls by tool. `stepsByTool` in `summary.json` holds the counts, and `trajectory.jsonl` holds each call with its input.

- With `EVORCA_SKILLS_MODE` set, being the self-improving LogLead agent, which `evorca evaluate --agent=loglead-skills` runs from this image. It keeps the [`skills`](../skills/README.md) agent's library in `/skills`, and while learning it reflects after each answer, as that agent does. See [The skill library](#the-skill-library).

## Non-goals

- Stopping the model from reading logs with bash. The prompt forbids it, and nothing enforces it, because whether the model complies is what a run measures.
- Logs for a task that has none. OpenRCA's `telecom` has no logs, and neither has one case of RCAEval's `re2-tt`, so there the agent works as `react` does, at the cost of the LogLead tools' descriptions in every request.
- Domain hints beyond RCA-Agent's prompt. The prompt is not tuned on the answer keys, and the agent never reads `query.csv` or `record.csv`.
- Streaming, context compaction, or memory between tasks.
- Enforcing the budget. The model proxy refuses requests past the budget. The agent only wraps up before that point.

## Public API

The image runs `node src/main.ts`, as the [container contract](../../packages/cli/README.md#run-an-agent-in-a-container) describes. Node 26 runs the TypeScript files as they are, so the image has no build step.

The container needs:

- `/task.json`, read-only. Without a `benchmark` field it is an OpenRCA task, and the agent uses the `instruction`, the `taskIndex`, and, if present, the `candidates`. With `"benchmark": "rcaeval"` it is an RCAEval task, and the agent uses the `instruction` and `candidates.services`, which it needs.
- `/data`, read-only, the scenario's telemetry for OpenRCA, or the case's folder for RCAEval.
- `/out`, writable.
- `/tmp`, writable, where the bash session starts. Files there count toward the container's memory.
- A network that reaches the Messages API at `ANTHROPIC_BASE_URL`, with the key in `ANTHROPIC_API_KEY`.

The environment:

| Variable                      | Meaning                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------- |
| `EVORCA_MODEL`                | The model, `claude-sonnet-5` by default. The agent knows the prices of this model.    |
| `EVORCA_EFFORT`               | `low`, `medium`, `high`, `xhigh`, or `max`. The default is `high`.                    |
| `EVORCA_TASK_BUDGET_USD`      | Optional. At 80% of this cost, the agent asks the model for its answer.               |
| `EVORCA_TASK_TIMEOUT_SECONDS` | Optional. At 80% of this time, the agent asks the model for its answer.               |
| `EVORCA_SEED`                 | Recorded in the summary. The model takes no seed, so two runs can answer differently. |

The bash session gets the same environment without the `ANTHROPIC_` and `EVORCA_` variables.

The agent writes three files to `/out`:

- `prediction.json`, the answer as OpenRCA prediction JSON, or as `{"ranking": [...]}` for RCAEval. The agent writes it when the model submits a valid answer, or, when the task ends without one, the valid part of the last answer that the agent rejected. Without either, the file does not exist.
- `trajectory.jsonl`, one JSON line per event: the task with the system prompt and the tools, each message to the model, each response with its usage and stop reason, each tool call with its input and output, and API errors.
- `summary.json`, how the task ended (`stopCause`), whether the answer was submitted, the steps, the token usage, the estimated cost, the model, the effort, and the SHA-256 of the system prompt and the tools.

With a library, the agent also reads `EVORCA_SKILLS_MODE`, `/skills`, and, while learning, `/feedback/feedback.json`, as the `skills` agent does. Its `summary.json` adds that agent's `reflection` and `skills`, and its trajectory adds the library's files to the task, a `phase` to each tool call of a task that reflects, and the library to each bash call that names `/skills`.

The process exits with 0 whenever the loop ends, with or without an answer. It exits with 1 only if the agent itself fails.

## The loop

Each request sends the same system prompt and tools, and appends to the same history, so the prompt cache serves every earlier turn. Thinking is adaptive, and its summaries go to the trajectory.

| Limit                      | Value               | Reason                                                                                   |
| -------------------------- | ------------------- | ---------------------------------------------------------------------------------------- |
| Tool calls                 | 50                  | RCA-Agent runs at most 25 controller steps, and each step can run code twice.            |
| Time per command           | 120 s               | RCA-Agent stops a cell after 60 s on two CPUs, as many as the container has.             |
| Output per command         | 16,000 characters   | Longer output keeps its start and its end.                                               |
| Output tokens per response | 16,000, then 32,000 | A response cut off at the limit is discarded and asked again once with the larger limit. |

After the last tool call, at 80% of the budget, or at 80% of the time, the agent refuses commands and asks for the answer. A model that ends its turn without an answer is asked once to submit. A refusal, a full context window, or an API error ends the task. The proxy's `evorca_budget_exhausted` 403 is one such error.

The model proxy ends a request after 15 minutes with a 504, which ends the task as an API error. The agent waits 16 minutes for each response, because the SDK retries a request that it times out, and the proxy may still serve that request. 32,000 output tokens is the most that the SDK, at its planning rate of 128,000 tokens an hour, expects to finish in 15 minutes.

## The skill library

With `EVORCA_SKILLS_MODE` set to `learning` or `frozen`, the agent works as the [`skills`](../skills/README.md) agent does on top of this agent's prompt and tools. The section that describes the library follows the LogLead section of the system prompt, and the first message ends with the library: its lessons, its files, and its `README.md`. The library's section and the reflection's messages are those of the `skills` agent, word for word, and so are the reflection's limits. The prompt says nothing more about LogLead than the baseline's does, so whether the library keeps using LogLead is up to the model.

In a `frozen` run with an empty library, the requests differ from those of the baseline only by that section and one sentence of the first message, and the tools are the same. While learning, the reflection may run commands and call the LogLead tools, at most 10 in all, and it ends at 95% of the budget or 90% of the time.

A skill is a script that the model runs with bash, so a trajectory has to show what the script does. After each bash call that names `/skills`, the agent lists the library in the tool call's event, under `skills`, with the path, size, and SHA-256 of each file. The first time a task sees a file's contents, the event also holds its text, if it is UTF-8 of at most 64 KiB. So the source of each skill that ran, as the call left it, is in the task's own trajectory.

## Update the background

```sh
pnpm --filter @evorca/agent-loglead extract-background
```

The script checks out OpenRCA at the pinned commit in `.cache/` and writes `background.json`. It fails if RCA-Agent's prompts changed where it edits them, or if their candidates differ from `@evorca/openrca`. Its module comment lists each edit.

## Dependencies

The image installs pinned versions from two lockfiles, because it builds without the workspace:

- `package-lock.json`, for `npm ci`. Make it again with `npm install --package-lock-only` in a copy of the folder outside the workspace.
- `requirements.txt`, Python packages with hashes. Make it again from `requirements.in` with the `uv pip compile` command at its top.

## Tests

`pnpm test` runs the loop against a local mock of the Messages API, through the real SDK.

`pnpm --filter @evorca/agent-loglead smoke` builds the image and runs one task in a container with the runner's restrictions, against the mock on an internal Docker network, over synthetic telemetry. It needs Docker.
