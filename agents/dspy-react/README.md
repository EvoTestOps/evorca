# @evorca/agent-dspy-react

The `dspy-react` agent. Claude investigates the telemetry in [DSPy](https://dspy.ai)'s ReAct loop with a bash tool, and reports the answer with DSPy's `submit` tool. Each benchmark is one entry in a table: its task, its DSPy signature with the domain knowledge, and its prediction. A new benchmark adds an entry, not a loop. The agent keeps no memory between tasks and does not improve itself.

## Scope

- Answering an OpenRCA task under the same conditions as [`react`](../react/README.md): the same domain knowledge (`background.json` is a copy of `react`'s), the same bash session and limits, the same answer fields, and the same Python packages for the model's commands.
- Answering an RCAEval task with a ranking of the candidate services. No command of evorca writes such a task yet, so only the tests run one.
- Recording each task in `react`'s trajectory format, so one analysis reads the tool use of both agents across runs.

## Non-goals

- Tuning DSPy's prompt. The system prompt is the one that DSPy's `ChatAdapter` renders from the signature.
- Optimizing the signature with a DSPy optimizer.
- Enforcing the budget. The model proxy refuses requests past the budget. The agent only wraps up before that point.

## Public API

The image runs `python3 -m agent`, as the [container contract](../../packages/cli/README.md#run-an-agent-in-a-container) describes.

The container needs:

- `/task.json`, read-only. Without a `benchmark` field, it is an OpenRCA task, and the agent uses the `scenario`, the `taskIndex`, the `instruction`, and, if present, the `candidates`. With `"benchmark": "rcaeval"`, it holds the `scenario`, the `case`, the `instruction`, and the `candidates` as `{"services": [...]}`.
- `/data`, read-only, the telemetry.
- `/out`, writable.
- `/tmp`, writable, where the bash session starts and `HOME` points. Files there count toward the container's memory.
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

- `prediction.json`, the answer. For OpenRCA it is OpenRCA prediction JSON, and for RCAEval `{"ranking": ["service-a", ...]}`. The agent writes the accepted answer, or, when the task ends without one, the valid fields of the last answer that DSPy rejected. Without either, the file does not exist.
- `trajectory.jsonl`, one JSON line per event as it happens.
- `summary.json`, how the task ended and what it cost.

The process exits with 0 whenever the loop ends, with or without an answer. It exits with 1 only if the agent itself fails.

### The trajectory

Each line of `trajectory.jsonl` has `at`, its time, and a `type`. The lines have the keys and meanings of `react`'s:

| `type`      | Keys                                                                   | When                                                                                  |
| ----------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `task`      | `task`, `model`, `effort`, `limits`, `promptSha256`, `system`, `tools` | Before the first request. The prompt and its hash are those of the first request.     |
| `user`      | `text`                                                                 | Before each request: the text of its last user message, the issue and the turns left. |
| `response`  | `turn`, `maxTokens`, `seconds`, `costUsd`, `message`                   | After each response. `message` is the Messages API response as it arrived.            |
| `tool`      | `step`, `id`, `name`, `input`, `output`, `isError`, `seconds`, `end`   | After each tool call of a response, in order.                                         |
| `api-error` | `status`, `errorType`, `message`                                       | After a request that failed, such as the proxy's `evorca_budget_exhausted` 403.       |

In a `tool` line, `step` counts the tool calls that ran, `submit` included, and is null for a call that did not run: an unknown tool, or a bash command refused at the wrap-up. `input` is what the model sent, and `output` is what it reads back, including DSPy's `Execution error in submit: ...` for a rejected answer. Only `bash` lines have `end`, which is `{"kind": "finished", "exitCode": 0}`, `{"kind": "timeout"}`, or `{"kind": "session-exit", "code": 3}`. A `bash` call has `isError` when its command timed out or ended the session, as in `react`, although DSPy hands that output to the model as an ordinary result.

`summary.json` holds `react`'s fields: `stopCause`, `wrapUp`, `answer`, `steps`, `turns`, `usage`, `model`, `effort`, `promptSha256`, `seed`, `estimatedCostUsd`, `budgetUsd`, `softBudgetUsd`, `startedAt`, `endedAt`, `seconds`, and `error` after an API error. `maxIters` takes the place of `maxSteps`, because DSPy limits turns and not tool calls. `terminationReason` is DSPy's own, `submit` or `forced_submit`. The `stopCause` is `submitted`, `no-answer`, `budget-exhausted`, `context-window`, or `api-error`, never `react`'s `refusal` or `max-tokens`.

## The loop

DSPy builds each request from the signature and the history of the task. The system prompt and the last message carry cache breakpoints, so each request reads the one before it from the prompt cache. Thinking is adaptive at the run's effort. DSPy's response cache is off, so every run is a fresh sample.

| Limit                      | Value             | Reason                                                                                                                                       |
| -------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Turns (`max_iters`)        | 50                | `react`'s 50 tool calls. DSPy counts model turns, and in `react`'s telecom baseline every turn made one tool call.                           |
| Time per command           | 120 s             | As in `react`.                                                                                                                               |
| Output per command         | 16,000 characters | As in `react`. Longer output keeps its start and its end. DSPy keeps the whole history, so this cap bounds what 50 turns add to the context. |
| Output tokens per response | 32,000            | `react`'s larger limit, without its first try at 16,000.                                                                                     |

The model proxy ends a request after 15 minutes. The agent waits 16 minutes for each response, so DSPy does not send again a request that the proxy may still serve.

After the last turn, DSPy asks once for the answer with `tool_choice` set to `submit`. At 80% of the budget or the time, the bash tool refuses the command, and the agent asks for the answer in the same way. A full context window or an API error ends the task. The proxy's `evorca_budget_exhausted` 403 is one such error.

DSPy behaves in three ways that `react` does not:

- The request that asks for the answer turns thinking off and sends no `output_config.effort`, so it runs at the model's default effort, `high`. The model proxy accepts it only in a run at effort `high`. At another effort, the proxy refuses it, and the task keeps the best answer so far.
- DSPy sends the model's earlier turns back as their tool calls, without the thinking and the text that came with them.
- DSPy indents the instructions of the signature in the system prompt.

## Dependencies

`requirements.txt` pins DSPy and the model's packages with hashes. Make it again from `requirements.in` with the `uv pip compile` command at its top. It resolves for every platform, so the same file serves the image and the tests on macOS and Linux. The model's packages are at `react`'s versions. `LITELLM_LOCAL_MODEL_COST_MAP=true` keeps DSPy from fetching model metadata from GitHub when it starts.

## Tests

`pnpm test` runs the agent's tests against a local mock of the Messages API, `test/mock_api.py`, through DSPy and the real bash session. It makes the Python environment in `.cache/agent-dspy-react/venv/` at the repository root, because a file in this folder would change the image's tag, and it needs `python3` 3.12 or later.

`python3 test/mock_api.py <replies.json> <port>` serves scripted replies on its own, such as for `evorca evaluate` with `EVORCA_UPSTREAM_URL`.
