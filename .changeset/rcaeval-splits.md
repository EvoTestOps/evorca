---
"@evorca/rcaeval": minor
---

`@evorca/rcaeval/scoring` exports `splitOf`, which puts each RCAEval case in the fixed `train`, `validation`, or `test` part of its scenario by the service and fault of its answer, and `splits`, the parts in order. The three repetitions of a service and fault always share a part, and every part holds every fault: 27, 18, and 45 cases of each scenario.
