---
"@evorca/cli": minor
---

The model proxy retries a request that the API answers with 429, 500, 502, 503, or 529, or that cannot reach the API, up to four times. It waits as long as `retry-after` asks, or else with exponential backoff, and stops once the task ends. Each retry is a line of `requests.jsonl` with its `retry` number, and `run.json` counts them in `retries`.
