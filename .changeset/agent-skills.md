---
"@evorca/agent-skills": minor
"@evorca/cli": minor
---

The `skills` agent is the `react` baseline with a skill library that it improves itself. Its scripts in `/skills` persist from one task of a scenario to the next, and after each answer the model reflects and adds or fixes scripts there. `evorca evaluate --agent=skills` mounts the run's `skills/` folder for every task and runs one task at a time.
