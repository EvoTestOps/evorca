---
"@evorca/cli": minor
---

`evorca optimize --agent=<agent> --method=meta-harness` improves the skill library of an agent that keeps skills, such as `skills`, on the train and validation tasks of a benchmark's split, evaluating each candidate with a frozen `evorca evaluate` run, then tests the seed library and the best candidate on the test tasks several times each. It keeps every candidate, evaluation, proposal, and the cost of each phase with its prompt-cache share in `data/optimizations/<benchmark>/<id>/optimization.json`, under hard budgets in US dollars and in metric calls. `--resume` continues a stopped optimization without paying for a result again, and `--seed-from` reuses the seed's results of an earlier one.
