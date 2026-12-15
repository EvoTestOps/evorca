---
"@evorca/agent-skills": minor
---

The `skills` agent answers RCAEval tasks. It ranks the candidate services of a case from its Parquet telemetry, which it reads with DuckDB, and while learning it reflects on the case's root cause after its answer. An RCAEval task gets no domain knowledge beyond its instruction, so RCA-Agent's OpenRCA background stays out of its prompt. OpenRCA tasks get the same prompt and outputs as before.
