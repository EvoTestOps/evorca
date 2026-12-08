---
"@evorca/agent-react": minor
"@evorca/cli": minor
---

`evorca evaluate --agent=react --loglead` gives the model the tools of the [LogLead](https://github.com/EvoTestOps/LogLead) MCP server. The prompt then tells the model to analyse logs with those tools and not with bash, and `summary.json` counts the tool calls by tool, so a run shows how far the model followed that instruction. Without `--loglead`, the agent's prompt is unchanged. `run.json` records the setting as `agent.logLead`.
