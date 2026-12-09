# OpenRCA bank results

Each folder here holds the `run.json`, `predictions.csv`, and `scores.json` of one finished `evorca evaluate` run on the `bank` scenario, copied from `data/runs/openrca/bank/` without changes. The [`@evorca/cli` README](../../../packages/cli/README.md) describes the three files.

## `react` with `claude-sonnet-5` at effort `high`

One pass of the [`react`](../../../agents/react/README.md) agent over all 136 tasks on 2026-12-08, at evorca commit `fd1c807`, with the image `evorca-agent-react:05c0a85526c3`. The agent sees the candidates. The pass is in two runs, because the model API was unreachable for about six minutes during the first one.

| Run                    | Rows      | Tasks | Answered | Requests | Cost (USD) |
| ---------------------- | --------- | ----: | -------: | -------: | ---------: |
| 20261208T080435Z-react | all       |   136 |       94 |     3473 |    72.8075 |
| 20261208T171151Z-react | 77 to 118 |    42 |       42 |     1381 |    29.8130 |
| Total                  |           |       |          |     4854 |   102.6205 |

In the first run, rows 77 to 118 ended as `no-prediction` within seconds and at no cost: the model proxy logged `upstream_timeout` for each of their requests. Its `scores.json` counts them as wrong, so its own total, 20.59% strict, is not the baseline. The second run ran the same 42 rows again, with the same image, commit, model, and effort, and another seed.

Taking each row from the second run if it is there, and from the first run otherwise:

| Accuracy (%)  | Tasks | Value |
| ------------- | ----: | ----: |
| total strict  |   136 | 38.97 |
| total partial |   136 | 52.76 |

This is one pass, so it has no spread. On `telecom`, six runs of the same agent have a standard deviation of 2.89 points of strict accuracy.

## Print the numbers again

`evorca report` does not pool runs that cover different rows, so a script merges the two:

```sh
python3 results/openrca/bank/merge.py
```

It reads the two `scores.json` files here, and calls no model and no scorer.

## Make the runs again

A pass costs about $100 and takes about eight hours at two tasks at a time. Follow [Evaluate an agent that calls a model](../../../packages/cli/README.md#evaluate-an-agent-that-calls-a-model), then run:

```sh
git checkout fd1c8073d001f4365db0b3c4b56b515ad086c015
pnpm evorca evaluate --benchmark=openrca --scenario=bank --agent=react --budget-usd=150
```

The first line of output must name the image `evorca-agent-react:05c0a85526c3`. Another tag means that `agents/react/` differs from these runs. The model takes no seed, so a new run gives a new sample.

## Limits

- One pass. The number has no standard deviation of its own.
- The two runs have different seeds, and the second ran about nine hours after the first began.
- Tasks that share a failure window ask about the same failure, so the 136 tasks are not independent.
- `claude-sonnet-5` is an alias. If the model behind it changes, a new run measures another model.
- The folders here leave out `tasks/`, which holds each task's trajectory, summary, container log, and request log.
