---
"@evorca/cli": minor
---

`evorca drift` compares how runs use their tools, from their stored trajectories alone. For each run it gives the tool mix, its Jensen-Shannon divergence from a set of `--baseline` runs with the noise floor among them, the share of its log steps that went through LogLead, and the accuracy, steps, model time, tokens, and cost of the run and each task. A task without logs shows its compliance as not applicable. Bash commands are read with sh-syntax, a shell parser.
