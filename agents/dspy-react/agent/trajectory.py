"""The task's trajectory, `/out/trajectory.jsonl`, in the `react` agent's
shape, so one analysis reads the trajectories of both agents. A DSPy callback
appends one JSON line per event as it happens, each with its time in `at`:

- `task`, before the first request: the task, the model, the effort, the
  limits, the system prompt and the tools of the first request, and their
  SHA-256.
- `user`, before each request: the text of its last user message, which DSPy
  writes with the issue on the first turn and the turns left on each turn.
- `response`: the turn, the output limit, the seconds, the estimated cost,
  and the Messages API response as it arrived.
- `tool`: one line per tool call of a response, with its step, its ID, its
  name, its input, the output that the model reads, whether it failed, its
  seconds, and for `bash` how the command ended.
- `api-error`: a request that failed, with its status, error type, and message.

The callback also adds up what the summary reports: the turns, the steps, the
token usage, the estimated cost, and the inputs of the last accepted and the
last rejected `submit` call.
"""

import hashlib
import json
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from dspy.utils.callback import BaseCallback
from dspy.utils.exceptions import LMProviderError, format_error_for_lm
from pydantic_core import to_jsonable_python

from .bash import CommandEnd


@dataclass(frozen=True)
class Prices:
    """Prices in US dollars per million tokens. Cache writes are five-minute writes."""

    input: float
    output: float
    cache_write: float
    cache_read: float


PRICES = {"claude-sonnet-5": Prices(input=2, output=10, cache_write=2.5, cache_read=0.2)}
"""The prices of each model that the agent can run, by model ID."""

USAGE_KEYS = ("input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")


def cost_usd(usage: dict[str, int], prices: Prices) -> float:
    """The cost of `usage`, in the keys of the Messages API, in US dollars."""
    return (
        usage.get("input_tokens", 0) * prices.input
        + usage.get("output_tokens", 0) * prices.output
        + usage.get("cache_creation_input_tokens", 0) * prices.cache_write
        + usage.get("cache_read_input_tokens", 0) * prices.cache_read
    ) / 1_000_000


class Trajectory(BaseCallback):
    """Writes the trajectory to `path` and keeps the totals of the task.

    `header` holds the fields of the `task` line other than the prompt. The
    `bash` tool reports how its command ended with `note_end`.
    """

    def __init__(
        self,
        path: Path,
        header: dict[str, Any],
        prices: Prices,
        max_tokens: int,
        clock: Callable[[], float] = time.time,
    ):
        self._path = path
        self._header = header
        self._prices = prices
        self._max_tokens = max_tokens
        self._clock = clock
        self._requests: dict[str, float] = {}
        self._calls: dict[str, tuple[dict[str, Any], float]] = {}
        self._pending: list[dict[str, Any]] = []
        self._tool_names: set[str] = set()
        self._end: CommandEnd | None = None
        self.prompt_sha256: str | None = None
        self.turns = 0
        self.steps = 0
        self.usage = {key: 0 for key in USAGE_KEYS}
        self.cost_usd = 0.0
        self.submitted: dict[str, Any] | None = None
        self.rejected: dict[str, Any] | None = None
        self.error: dict[str, Any] | None = None

    def _log(self, event: dict[str, Any]) -> None:
        at = datetime.fromtimestamp(self._clock(), UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        with self._path.open("a") as file:
            file.write(json.dumps({"at": at, **event}, ensure_ascii=False) + "\n")

    def note_end(self, end: CommandEnd) -> None:
        """Records how the command of the running `bash` call ended."""
        self._end = end

    def on_lm_start(self, call_id: str, instance: Any, inputs: dict[str, Any]) -> None:
        request = inputs["prompt"]
        if self.prompt_sha256 is None:
            system = request.system if isinstance(request.system, str) else _text(request.system or ())
            tools = [{"name": t.name, "description": t.description, "input_schema": t.parameters} for t in request.tools]
            self._tool_names = {tool["name"] for tool in tools}
            prompt = json.dumps({"system": system, "tools": tools}, separators=(",", ":"), ensure_ascii=False)
            self.prompt_sha256 = hashlib.sha256(prompt.encode()).hexdigest()
            self._log({"type": "task", **self._header, "promptSha256": self.prompt_sha256, "system": system, "tools": tools})
        self.flush()
        last = request.messages[-1] if request.messages else None
        if last is not None and last.role == "user" and (text := _text(last.parts)):
            self._log({"type": "user", "text": text})
        self._requests[call_id] = self._clock()

    def on_lm_end(self, call_id: str, outputs: Any, exception: BaseException | None = None) -> None:
        started = self._requests.pop(call_id, self._clock())
        if exception is not None:
            provider = isinstance(exception, LMProviderError)
            self.error = {
                "status": exception.status if provider else None,
                "errorType": exception.provider_code if provider else None,
                "message": str(exception),
            }
            self._log({"type": "api-error", **self.error})
            return
        message = outputs.provider_data
        usage = {key: message.get("usage", {}).get(key) or 0 for key in USAGE_KEYS}
        self.turns += 1
        self.usage = {key: self.usage[key] + usage[key] for key in USAGE_KEYS}
        cost = cost_usd(usage, self._prices)
        self.cost_usd += cost
        self._log(
            {
                "type": "response",
                "turn": self.turns,
                "maxTokens": self._max_tokens,
                "seconds": round(self._clock() - started, 3),
                "costUsd": cost,
                "message": message,
            }
        )
        self._pending = [block for block in message.get("content", []) if block.get("type") == "tool_use"]

    def on_tool_start(self, call_id: str, instance: Any, inputs: dict[str, Any]) -> None:
        while self._pending and self._pending[0]["name"] != instance.name:
            self._not_run(self._pending.pop(0))
        call = self._pending.pop(0) if self._pending else {"id": None, "name": instance.name, "input": inputs}
        self._calls[call_id] = (call, self._clock())
        self._end = None

    def on_tool_end(self, call_id: str, outputs: Any, exception: BaseException | None = None) -> None:
        call, started = self._calls.pop(call_id)
        seconds = round(self._clock() - started, 3)
        if exception is not None and not isinstance(exception, Exception):
            # ReAct passes on only an Exception to the model. Anything else ends the loop.
            self._tool(call, None, str(exception), True, seconds)
            return
        self.steps += 1
        if exception is not None:
            output = f"Execution error in {call['name']}: {format_error_for_lm(exception, traceback_frames=5)}"
        else:
            output = outputs if isinstance(outputs, str) else json.dumps(to_jsonable_python(outputs), ensure_ascii=False)
        failed = exception is not None or (self._end is not None and self._end["kind"] != "finished")
        if call["name"] == "submit":
            if exception is None:
                self.submitted = call["input"]
            else:
                self.rejected = call["input"]
        self._tool(call, self.steps, output, failed, seconds, self._end)
        self._end = None

    def flush(self) -> None:
        """Logs the tool calls of the last response that did not run."""
        while self._pending:
            self._not_run(self._pending.pop(0))

    def _not_run(self, call: dict[str, Any]) -> None:
        unknown = call["name"] not in self._tool_names
        self._tool(call, None, f"Unknown tool: {call['name']}" if unknown else "Not run.", True, 0.0)

    def _tool(
        self,
        call: dict[str, Any],
        step: int | None,
        output: str,
        failed: bool,
        seconds: float,
        end: CommandEnd | None = None,
    ) -> None:
        event = {
            "type": "tool",
            "step": step,
            "id": call["id"],
            "name": call["name"],
            "input": call["input"],
            "output": output,
            "isError": failed,
            "seconds": seconds,
        }
        self._log(event if end is None else {**event, "end": end})


def _text(parts: Any) -> str:
    return "".join(getattr(part, "text", "") for part in parts if getattr(part, "type", None) == "text")
