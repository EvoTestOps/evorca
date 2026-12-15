---
"@evorca/agent-dspy-react": minor
"@evorca/cli": minor
---

The `dspy-react` agent investigates a task with Claude in DSPy's ReAct loop, with the bash tool, domain knowledge, and limits of the `react` agent. Each benchmark is one signature in a table: OpenRCA, and RCAEval with a ranking of services as its answer. It writes its trajectory and summary in the `react` agent's format. `evorca evaluate --agent=dspy-react` runs it.
