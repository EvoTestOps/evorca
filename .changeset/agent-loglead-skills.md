---
"@evorca/agent-loglead": minor
"@evorca/cli": minor
---

`evorca evaluate --agent=loglead-skills` runs the self-improving LogLead agent: the `loglead` agent with the `skills` agent's library and reflection, from the `loglead` image. With an empty, frozen library its requests are the `loglead` agent's with the library's section and description added. Each bash call that names `/skills` records the library in the trajectory, with the text of each file the first time a task sees it, so a trajectory shows what a skill script held when it ran. An agent's `folder` in the CLI's table names the folder that its image builds from. The `loglead` agent without `EVORCA_SKILLS_MODE` behaves as before.
