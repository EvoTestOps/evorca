---
"@evorca/agent-loglead": minor
"@evorca/cli": minor
---

The `loglead` agent is the `react` agent with the tools of the [LogLead](https://github.com/EvoTestOps/LogLead) MCP server. Its prompt tells the model to analyse logs with those tools and not with bash, and `summary.json` counts the tool calls by tool, so a run shows how far the model followed that instruction. `evorca evaluate --agent=loglead` runs it.
