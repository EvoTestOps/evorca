---
"@evorca/cli": minor
---

`evorca evaluate --model` takes five open-weight models on Fireworks: Kimi K3.1 Pro, GLM-5.3, GLM 5.3 Flash, and DeepSeek V4.1 Flash 1017 and 1214, with their prices. The model proxy forwards the agents' requests to Fireworks' Messages API with the key from `FIREWORKS_API_KEY`, sends the bash tool as a custom tool, and keeps a task's requests on one cache. `run.json` lists what differs from a run of Claude in `model.adaptation`, and each scenario's summary gives the share of input that the cache served.
