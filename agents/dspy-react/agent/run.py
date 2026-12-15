"""Runs the agent on one task: DSPy's ReAct with a bash tool over the
telemetry, ending in DSPy's `submit` tool, whose arguments are the output
fields of the benchmark's signature.

DSPy calls the model through the Messages API at `ANTHROPIC_BASE_URL`, with
adaptive thinking at the run's effort and without DSPy's response cache, so
every run is a fresh sample. The system prompt and the history carry cache
breakpoints, so each request reads the one before it from the prompt cache.

ReAct runs at most `max_iters` turns and then asks once for the answer with
`tool_choice` set to `submit`. At 80% of the task's budget or time, the bash
tool refuses to run and ends the loop, and the agent asks for the answer in
the same way. Every outcome keeps the best answer so far: the accepted one,
or the valid fields of the last rejected one.
"""

import json
import sys
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import dspy
from dspy.utils.exceptions import AdapterParseError, ContextWindowExceededError, LMError

from .bash import BashSession, describe
from .benchmarks import load_task
from .trajectory import PRICES, Trajectory

EFFORTS = ("low", "medium", "high", "xhigh", "max")


@dataclass(frozen=True)
class Limits:
    """The limits of a task: ReAct's turns, the time and output of one
    command, and the output tokens of one response."""

    max_iters: int
    command_timeout_seconds: float
    output_chars: int
    max_tokens: int


LIMITS = Limits(max_iters=50, command_timeout_seconds=120, output_chars=16_000, max_tokens=32_000)
"""The `react` agent's limits, with its 50 tool calls as 50 turns."""

REQUEST_TIMEOUT_SECONDS = 16 * 60
"""Past the model proxy's 15-minute cut, so a request that the proxy still
serves is not sent again."""

WRAP_UP_SHARE = 0.8


@dataclass(frozen=True)
class Config:
    """The agent's settings from the environment."""

    model: str
    effort: str
    base_url: str
    api_key: str
    budget_usd: float | None
    timeout_seconds: float | None
    seed: str | None


def read_config(env: Mapping[str, str]) -> Config:
    """Reads the agent's settings from `env`.

    Raises ValueError if the model has no prices, the effort is unknown, the
    API key is missing, or the budget or the timeout is not a positive number.
    """
    model = env.get("EVORCA_MODEL", "claude-sonnet-5")
    if model not in PRICES:
        raise ValueError(f"No prices for EVORCA_MODEL {model}")
    effort = env.get("EVORCA_EFFORT", "high")
    if effort not in EFFORTS:
        raise ValueError(f"Unknown EVORCA_EFFORT {effort}")
    api_key = env.get("ANTHROPIC_API_KEY")
    if not api_key:
        raise ValueError("ANTHROPIC_API_KEY is not set")
    return Config(
        model=model,
        effort=effort,
        base_url=env.get("ANTHROPIC_BASE_URL", "https://api.anthropic.com"),
        api_key=api_key,
        budget_usd=_positive(env, "EVORCA_TASK_BUDGET_USD"),
        timeout_seconds=_positive(env, "EVORCA_TASK_TIMEOUT_SECONDS"),
        seed=env.get("EVORCA_SEED"),
    )


def _positive(env: Mapping[str, str], name: str) -> float | None:
    text = env.get(name, "")
    if text == "":
        return None
    try:
        value = float(text)
    except ValueError:
        value = 0.0
    if not 0 < value < float("inf"):
        raise ValueError(f"{name} is not a positive number: {text}")
    return value


def shell_environment(env: Mapping[str, str]) -> dict[str, str]:
    """The environment of the bash session: the agent's own, without the API
    key, the proxy's address, and the agent's settings."""
    return {name: value for name, value in env.items() if not name.startswith(("ANTHROPIC_", "EVORCA_"))}


class WrapUp(BaseException):
    """Raised by the bash tool past the soft budget or deadline. ReAct reports
    an Exception from a tool to the model, but lets this end its loop."""

    def __init__(self, reason: str):
        super().__init__(f"Not run: the {reason} for this issue is almost spent.")
        self.reason = reason


def preamble(limits: Limits) -> str:
    """The instructions that every benchmark shares: the role, the container, and the tools."""
    return f"""You are a DevOps assistant for failure diagnosis. To solve the given issue, you analyze the telemetry files of the target system by running commands with the bash tool, and you approximate the answer step-by-step from the results. When you have found the answer, you report it with the submit tool.

## YOUR ENVIRONMENT

- The bash tool runs commands in a Linux container without network access. The bash session keeps its working directory, variables, and files between calls. Each `python3` call is a new process, so Python variables do not persist: save results that you want to reuse to files in `/tmp/`.
- The telemetry directory is `/data/`, which is read-only. `/tmp/` is writable, and the bash session starts there. Files in `/tmp/` count toward your memory limit.
- Python 3 is installed with pandas, pytz, and DuckDB.
- Some telemetry files are larger than 1 GB, more than fits in your memory. Query large CSV files with DuckDB, which streams them from disk, and load only the rows or aggregates that you need into pandas. For example: `python3 -c "import duckdb; duckdb.sql(\\"SELECT cmdb_id, count(*) FROM read_csv('/data/<date>/metric/<file>.csv') GROUP BY cmdb_id\\").show()"`. DuckDB sets its memory limit and its threads from the container's limits, and it spills to `.tmp/` in the working directory, so run it from `/tmp/`.
- A command that runs longer than {limits.command_timeout_seconds:g} seconds is stopped, and the bash session restarts: its working directory and variables are lost, but files remain.
- Output longer than {limits.output_chars} characters is cut in the middle, so print only what you need."""


def run_task(
    task_value: Any,
    config: Config,
    out_dir: Path,
    shell_cwd: str,
    shell_env: Mapping[str, str],
    limits: Limits = LIMITS,
    clock: Callable[[], float] = time.time,
) -> dict[str, Any]:
    """Runs the agent on the task in `task_value`, the JSON value of
    `/task.json`, writes its files to `out_dir`, and returns the summary.

    Raises ValueError if the task is not one that the agent knows.
    """
    benchmark, task = load_task(task_value)
    dspy.configure_cache(enable_disk_cache=False, enable_memory_cache=False)
    started = clock()
    soft_budget = None if config.budget_usd is None else config.budget_usd * WRAP_UP_SHARE
    deadline = None if config.timeout_seconds is None else started + config.timeout_seconds * WRAP_UP_SHARE
    limits_json = {
        "maxIters": limits.max_iters,
        "commandTimeoutSeconds": limits.command_timeout_seconds,
        "outputChars": limits.output_chars,
    }
    header = {"task": task_value, "model": config.model, "effort": config.effort, "limits": limits_json}
    trajectory = Trajectory(out_dir / "trajectory.jsonl", header, PRICES[config.model], limits.max_tokens, clock)
    shell = BashSession(shell_cwd, shell_env, limits.command_timeout_seconds, limits.output_chars)
    wrap_up: str | None = None

    def bash(command: str) -> str:
        nonlocal wrap_up
        if soft_budget is not None and trajectory.cost_usd >= soft_budget:
            wrap_up = "budget"
        elif deadline is not None and clock() >= deadline:
            wrap_up = "time"
        if wrap_up is not None:
            raise WrapUp(wrap_up)
        result = shell.run(command)
        trajectory.note_end(result.end)
        return describe(result, limits.command_timeout_seconds)

    tool = dspy.Tool(
        bash,
        name="bash",
        desc="Run a command in the persistent bash session and return its output.",
        args={"command": {"type": "string", "description": "The bash command to run."}},
    )
    signature = benchmark.signature(task)
    signature = signature.with_instructions(f"{preamble(limits)}\n\n{signature.instructions}")
    agent = dspy.ReAct(signature, tools=[tool], max_iters=limits.max_iters)
    lm = dspy.LM(
        f"anthropic/{config.model}",
        api_base=f"{config.base_url.rstrip('/')}/v1",
        api_key=config.api_key,
        cache=False,
        reasoning_effort=config.effort,
        max_tokens=limits.max_tokens,
        num_retries=5,
        timeout=REQUEST_TIMEOUT_SECONDS,
        prompt_cache=dspy.lm15.CacheConfig(prefix="history"),
    )
    inputs = {"issue": task.instruction}
    history = dspy.History(messages=[])
    termination: str | None = None
    with dspy.context(lm=lm, callbacks=[trajectory]):
        try:
            try:
                answered = agent(**inputs, history=history)
            except WrapUp:
                answered = agent(**({} if history.messages else inputs), history=history, max_iters=0)
            termination = answered.termination_reason
            stop_cause = "submitted"
        except LMError as error:
            if error.provider_code == "evorca_budget_exhausted":
                stop_cause = "budget-exhausted"
            elif isinstance(error, ContextWindowExceededError):
                stop_cause = "context-window"
            else:
                stop_cause = "api-error"
        except (ValueError, AdapterParseError) as error:
            print(f"No answer: {error}", file=sys.stderr)
            stop_cause = "no-answer"
        finally:
            shell.restart()
            trajectory.flush()
    if wrap_up is None and termination == "forced_submit" and trajectory.turns > limits.max_iters:
        wrap_up = "steps"

    accepted = trajectory.submitted if stop_cause == "submitted" else None
    prediction = benchmark.prediction(task, accepted or trajectory.rejected or {})
    if prediction is not None:
        (out_dir / "prediction.json").write_text(json.dumps(prediction, ensure_ascii=False))
    ended = clock()
    summary = {
        "stopCause": stop_cause,
        "wrapUp": wrap_up,
        "answer": "none" if prediction is None else "submitted" if accepted is not None else "partial",
        "terminationReason": termination,
        "steps": trajectory.steps,
        "turns": trajectory.turns,
        "usage": trajectory.usage,
        "model": config.model,
        "effort": config.effort,
        "promptSha256": trajectory.prompt_sha256,
        "seed": config.seed,
        "estimatedCostUsd": trajectory.cost_usd,
        "budgetUsd": config.budget_usd,
        "softBudgetUsd": soft_budget,
        "maxIters": limits.max_iters,
        "startedAt": _iso(started),
        "endedAt": _iso(ended),
        "seconds": round(ended - started, 3),
        **({} if stop_cause in ("submitted", "no-answer") else {"error": trajectory.error}),
    }
    (out_dir / "summary.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n")
    return summary


def _iso(seconds: float) -> str:
    return datetime.fromtimestamp(seconds, UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
