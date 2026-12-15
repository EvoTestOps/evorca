---
"@evorca/cli": minor
"@evorca/rcaeval": minor
---

`evorca fetch`, `evorca evaluate`, `evorca report`, and `evorca watch` take `--benchmark=rcaeval`, with the RE2 scenarios `re2-ob`, `re2-ss`, and `re2-tt`. A task is one case: the agent reads the case at `/task.json` and its telemetry folder at `/data`, and answers with a ranking of services. RCAEval's own evaluator scores the cases of the run, and the summary is its AC@1, AC@3, AC@5, and Avg@5, over all of the run's cases and for each fault. In a `learning` run of an agent that keeps skills, the feedback on a task is the root cause of its case. `scoreWithOfficialEvaluator` takes `cases`, to score only those cases.
