---
"@evorca/agent-loglead": minor
---

The `loglead` agent answers RCAEval tasks. It ranks the candidate services of a case, and the model analyses the case's `logs.parquet` with the LogLead tools once `/agent/rcaeval_log_root.py` has written it as a log root. OpenRCA tasks get the same prompt, requests, and outputs as before.
