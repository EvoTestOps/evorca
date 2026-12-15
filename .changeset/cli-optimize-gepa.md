---
"@evorca/cli": minor
---

`evorca optimize --method=gepa` runs GEPA 0.1.4's own `gepa.optimize` loop, pinned in `gepa/uv.lock`, on the `LESSONS.md` of the agent's library. Every evaluation that GEPA asks for runs in the agent's containers through the optimization's budgets and reuses each result on disk, and every reflection goes through the model proxy with a cache breakpoint after the parent's text. A resume continues GEPA's saved state.
