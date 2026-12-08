# OpenRCA market-cloudbed-1 results

Each folder here holds the `run.json`, `predictions.csv`, and `scores.json` of one finished `evorca evaluate` run on the `market-cloudbed-1` scenario, copied from `data/runs/openrca/market-cloudbed-1/` without changes. The [`@evorca/cli` README](../../../packages/cli/README.md) describes the three files.

## `react` with `claude-sonnet-5` at effort `high`

One pass of the [`react`](../../../agents/react/README.md) agent over all 70 tasks on 2026-12-08, at evorca commit `fd1c807`, with the image `evorca-agent-react:05c0a85526c3`. The agent sees the candidates. All 70 tasks were answered, in 2404 model requests that cost $41.5370.

| Accuracy (%)   | Tasks | Value |
| -------------- | ----: | ----: |
| easy strict    |    30 | 53.33 |
| easy partial   |    30 | 63.33 |
| middle strict  |    29 | 44.83 |
| middle partial |    29 | 63.79 |
| hard strict    |    11 |  9.09 |
| hard partial   |    11 | 50.00 |
| total strict   |    70 | 42.86 |
| total partial  |    70 | 61.43 |

This is one pass, so it has no spread. On `telecom`, six runs of the same agent have a standard deviation of 2.89 points of strict accuracy.

## Print the numbers again

`evorca report` reads runs from `data/runs/`, which git ignores. From the repository root, copy the run there, then name it:

```sh
mkdir -p data/runs/openrca/market-cloudbed-1
cp -R results/openrca/market-cloudbed-1/20261208T080435Z-react data/runs/openrca/market-cloudbed-1/
pnpm evorca report --benchmark=openrca --scenario=market-cloudbed-1 20261208T080435Z-react
```

## Make the run again

Follow [Evaluate an agent that calls a model](../../../packages/cli/README.md#evaluate-an-agent-that-calls-a-model), then run:

```sh
git checkout fd1c8073d001f4365db0b3c4b56b515ad086c015
pnpm evorca evaluate --benchmark=openrca --scenario=market-cloudbed-1 --agent=react --budget-usd=80
```

The first line of output must name the image `evorca-agent-react:05c0a85526c3`. Another tag means that `agents/react/` differs from this run. The model takes no seed, so a new run gives a new sample.

## Limits

- One pass. The number has no standard deviation of its own.
- Tasks that share a failure window ask about the same failure, so the 70 tasks are not independent.
- `claude-sonnet-5` is an alias. If the model behind it changes, a new run measures another model.
- The folder here leaves out `tasks/`, which holds each task's trajectory, summary, container log, and request log.
