"""The benchmarks that the agent answers, as a table. Each entry parses its
task from `/task.json`, gives the DSPy signature that the model answers with
its domain knowledge in the instructions, and turns the input of a `submit`
call into the prediction that `/out/prediction.json` holds. Adding a
benchmark adds an entry and nothing else.
"""

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import dspy

from . import openrca, rcaeval


@dataclass(frozen=True)
class Benchmark:
    """How the agent answers one benchmark. `parse` raises ValueError for a
    task it cannot read, and `prediction` returns None for an answer with
    nothing valid in it."""

    parse: Callable[[dict[str, Any]], Any]
    signature: Callable[[Any], type[dspy.Signature]]
    prediction: Callable[[Any, dict[str, Any]], dict[str, Any] | None]


benchmarks: dict[str, Benchmark] = {
    "openrca": Benchmark(openrca.parse, openrca.signature, openrca.prediction),
    "rcaeval": Benchmark(rcaeval.parse, rcaeval.signature, rcaeval.prediction),
}


def load_task(value: Any) -> tuple[Benchmark, Any]:
    """Returns the benchmark of the JSON value of `/task.json` and its task. A
    task without a `benchmark` field is an OpenRCA task.

    Raises ValueError if the value is not an object, names an unknown
    benchmark, or is not a task of its benchmark.
    """
    if not isinstance(value, dict):
        raise ValueError("task.json is not an object")
    name = value.get("benchmark", "openrca")
    benchmark = benchmarks.get(name) if isinstance(name, str) else None
    if benchmark is None:
        raise ValueError(f"task.json names an unknown benchmark: {name!r}")
    return benchmark, benchmark.parse(value)
