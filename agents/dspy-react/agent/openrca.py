"""The OpenRCA entry of the benchmark table: the task in `/task.json`, the
signature that the model answers, and the prediction that `evorca evaluate`
scores.

The domain knowledge in the instructions is RCA-Agent's, from
`background.json`, a copy of the `react` agent's. The answer rules follow the
`react` agent's `submit_answer` tool: one root cause per failure, each with a
datetime, a component, and a reason, any of them null. The output fields are
the same for every task of a scenario, so the tools and the instructions are
too, and only the validator knows which fields the task scores.

OpenRCA's evaluator finds each root cause in the prediction with a regular
expression that expects the fields in the order datetime, component, reason,
so `prediction` writes them in that order.
"""

import json
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Annotated, Any, Literal, Optional

import dspy
import pydantic

TASK_INDICES = ("task_1", "task_2", "task_3", "task_4", "task_5", "task_6", "task_7")

FIELDS = ("datetime", "component", "reason")

SCORED_FIELDS = {
    "task_1": ("datetime",),
    "task_2": ("reason",),
    "task_3": ("component",),
    "task_4": ("datetime", "reason"),
    "task_5": ("datetime", "component"),
    "task_6": ("component", "reason"),
    "task_7": ("datetime", "component", "reason"),
}

INPUT_NAMES = {"datetime": "occurrence_datetime", "component": "component", "reason": "reason"}

PREDICTION_NAMES = {
    "datetime": "root cause occurrence datetime",
    "component": "root cause component",
    "reason": "root cause reason",
}

_BACKGROUND = json.loads((Path(__file__).parent.parent / "background.json").read_text())
_PLACEHOLDER = "{cand}"


@dataclass(frozen=True)
class Candidates:
    """The root cause components and reasons that an answer can name."""

    components: tuple[str, ...]
    reasons: tuple[str, ...]


@dataclass(frozen=True)
class Task:
    """One OpenRCA task. `candidates` is None unless the agent sees them."""

    scenario: str
    row: int
    task_index: str
    instruction: str
    candidates: Candidates | None


def parse(value: dict[str, Any]) -> Task:
    """Parses the JSON object of `/task.json`.

    Raises ValueError if a field is missing or has the wrong type, or if the
    scenario has no background.
    """
    scenario, row, task_index = value.get("scenario"), value.get("row"), value.get("taskIndex")
    instruction, candidates = value.get("instruction"), value.get("candidates")
    if not isinstance(scenario, str) or scenario not in _BACKGROUND["scenarios"]:
        raise ValueError(f"task.json has no known scenario: {scenario!r}")
    if not isinstance(row, int) or isinstance(row, bool):
        raise ValueError("task.json has no row")
    if task_index not in TASK_INDICES:
        raise ValueError(f"task.json has an unknown taskIndex: {task_index!r}")
    if not isinstance(instruction, str):
        raise ValueError("task.json has no instruction")
    return Task(scenario, row, task_index, instruction, None if candidates is None else _candidates(candidates))


def _candidates(value: Any) -> Candidates:
    lists = [value.get(key) if isinstance(value, dict) else None for key in ("components", "reasons")]
    if not all(isinstance(names, list) and all(isinstance(n, str) for n in names) for names in lists):
        raise ValueError("task.json has candidates without lists of components and reasons")
    return Candidates(tuple(lists[0]), tuple(lists[1]))


def signature(task: Task) -> type[dspy.Signature]:
    """Returns the signature of `task`. With candidates, the component and the
    reason must be one of them."""
    scored = SCORED_FIELDS[task.task_index]

    def field(names: tuple[str, ...] | None, description: str) -> Any:
        kind = str if names is None else Literal[names]
        return (Optional[kind], pydantic.Field(description=f"{description} null if the issue does not ask for it."))

    def check(cause: pydantic.BaseModel) -> pydantic.BaseModel:
        for name in (INPUT_NAMES[scored_field] for scored_field in scored):
            if getattr(cause, name) is None:
                raise ValueError(f"{name} is null, but the issue asks for it.")
        moment = cause.occurrence_datetime
        if moment is not None and not _is_datetime(moment):
            raise ValueError(f"occurrence_datetime {moment!r} is not a datetime in the format YYYY-MM-DD HH:MM:SS.")
        return cause

    candidates = task.candidates
    root_cause = pydantic.create_model(
        "RootCause",
        occurrence_datetime=field(None, "When the root cause occurred, in UTC+8, in the format YYYY-MM-DD HH:MM:SS."),
        component=field(None if candidates is None else candidates.components, "The root cause component."),
        reason=field(None if candidates is None else candidates.reasons, "The root cause reason."),
        __validators__={"check": pydantic.model_validator(mode="after")(check)},
    )
    return dspy.Signature(
        {
            "issue": (str, dspy.InputField(desc="The failure to diagnose.")),
            "root_causes": (
                Annotated[list[root_cause], pydantic.Field(min_length=1)],
                dspy.OutputField(desc="One root cause per failure, as many as the issue says occurred."),
            ),
        },
        _instructions(task),
    )


def _instructions(task: Task) -> str:
    scenario = _BACKGROUND["scenarios"][task.scenario]
    cand = _candidates_section(task.candidates, scenario)
    schema = scenario["schema"]
    domain = schema.replace(f"\n\n{_PLACEHOLDER}\n\n", "\n\n") if cand is None else schema.replace(_PLACEHOLDER, cand)
    select = (
        []
        if task.candidates is None
        else [
            "- Select each root cause component and reason from the possible root cause components and reasons above."
        ]
    )
    answer = [
        "## YOUR ANSWER",
        "",
        "Call submit once, when you have found the root causes. It ends your investigation.",
        "",
        "- Give one root cause per failure, as many as the issue says occurred.",
        "- Give only the fields that the issue asks for, and set the others to null.",
        "- Give the root cause occurrence datetime in UTC+8, in the format `YYYY-MM-DD HH:MM:SS`.",
        *select,
        "- Do not be too conservative in selecting the root cause components and reasons. Be decisive to infer a possible answer based on your current observation.",
        "",
        "The answer is scored field by field. A datetime is correct within one minute of the true root cause occurrence time, and a component or a reason is correct only if it is exactly the true one. If the number of root causes differs from the number of failures, every field scores zero. The order of the root causes does not matter.",
    ]
    return "\n\n".join(["There is some domain knowledge for you:", domain, _BACKGROUND["rules"], "\n".join(answer)])


def _candidates_section(candidates: Candidates | None, scenario: dict[str, Any]) -> str | None:
    if candidates is None:
        return None
    if (list(candidates.components), list(candidates.reasons)) == (
        scenario["candidates"]["components"],
        scenario["candidates"]["reasons"],
    ):
        return scenario["cand"]

    def bullets(names: tuple[str, ...]) -> str:
        return "\n".join(f"- {name}" for name in names)

    return f"## POSSIBLE ROOT CAUSE COMPONENTS:\n\n{bullets(candidates.components)}\n\n## POSSIBLE ROOT CAUSE REASONS:\n\n{bullets(candidates.reasons)}"


def prediction(task: Task, answer: dict[str, Any]) -> dict[str, Any] | None:
    """Returns the OpenRCA prediction of the input of a `submit` call, such as
    `{"1": {"root cause occurrence datetime": "2020-04-11 00:05:00"}}`. It keeps
    each field that is valid on its own, so a rejected answer still gives its
    valid fields. It returns None if no field is valid."""
    causes = answer.get("root_causes")
    if not isinstance(causes, list):
        return None
    kept = []
    for cause in causes:
        if not isinstance(cause, dict):
            continue
        values = {field: cause.get(INPUT_NAMES[field]) for field in FIELDS}
        kept.append(
            {PREDICTION_NAMES[f]: v for f, v in values.items() if _valid(f, v, task.candidates)}
        )
    if not any(kept):
        return None
    return {str(i + 1): cause for i, cause in enumerate(kept)}


def _valid(field: str, value: Any, candidates: Candidates | None) -> bool:
    if not isinstance(value, str) or value.strip() == "":
        return False
    if field == "datetime":
        return _is_datetime(value)
    allowed = None if candidates is None else candidates.components if field == "component" else candidates.reasons
    return allowed is None or value in allowed


def _is_datetime(text: str) -> bool:
    try:
        return datetime.strptime(text, "%Y-%m-%d %H:%M:%S").strftime("%Y-%m-%d %H:%M:%S") == text
    except ValueError:
        return False
