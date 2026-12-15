"""The RCAEval entry of the benchmark table: the task in `/task.json`, the
signature that the model answers, and the prediction to score. The answer is
a ranking of the candidate services, the most likely root cause first.

No command of evorca writes an RCAEval task yet. The shape here is the one
that the benchmark's support will write.
"""

from dataclasses import dataclass
from typing import Annotated, Any, Literal

import dspy
import pydantic


@dataclass(frozen=True)
class Task:
    """One RCAEval case and the services that can be its root cause."""

    scenario: str
    case: str
    instruction: str
    services: tuple[str, ...]


def parse(value: dict[str, Any]) -> Task:
    """Parses the JSON object of `/task.json`.

    Raises ValueError if a field is missing or has the wrong type.
    """
    scenario, case, instruction = value.get("scenario"), value.get("case"), value.get("instruction")
    candidates = value.get("candidates")
    services = candidates.get("services") if isinstance(candidates, dict) else None
    if not isinstance(scenario, str) or not isinstance(case, str) or not isinstance(instruction, str):
        raise ValueError("task.json needs a scenario, a case, and an instruction")
    if not isinstance(services, list) or not services or not all(isinstance(s, str) for s in services):
        raise ValueError("task.json has no list of candidate services")
    return Task(scenario, case, instruction, tuple(services))


def signature(task: Task) -> type[dspy.Signature]:
    """Returns the signature of `task`. The ranking names only candidate services."""
    services = "\n".join(f"- {service}" for service in task.services)
    instructions = "\n\n".join(
        [
            f"## POSSIBLE ROOT CAUSE SERVICES:\n\n{services}",
            "## YOUR ANSWER\n\nCall submit once, when you have ranked the services. It ends your investigation. Rank the possible root cause services by how likely each one is the root cause of the failure, the most likely first. Name each service at most once. Services that you leave out rank below the ones that you name.",
        ]
    )
    return dspy.Signature(
        {
            "issue": (str, dspy.InputField(desc="The failure to diagnose.")),
            "ranking": (
                Annotated[list[Literal[task.services]], pydantic.Field(min_length=1)],
                dspy.OutputField(desc="The possible root cause services, the most likely root cause first."),
            ),
        },
        instructions,
    )


def prediction(task: Task, answer: dict[str, Any]) -> dict[str, Any] | None:
    """Returns `{"ranking": [...]}` from the input of a `submit` call. It keeps
    the first mention of each candidate service and drops anything else. It
    returns None if no candidate service remains."""
    ranking = answer.get("ranking")
    if not isinstance(ranking, list):
        return None
    kept = list(dict.fromkeys(service for service in ranking if service in task.services))
    return {"ranking": kept} if kept else None
