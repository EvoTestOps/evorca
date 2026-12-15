import json
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any

from agent.run import LIMITS, Config, Limits, run_task, shell_environment
from mock_api import MockApi, Reply, bash_call, error, message, thought, tool_use

OPENRCA_TASK = {
    "scenario": "telecom",
    "row": 4,
    "taskIndex": "task_7",
    "instruction": "On April 11, 2020, between 00:00 and 00:30, a failure occurred.",
    "candidates": {"components": ["os_001", "docker_003"], "reasons": ["CPU fault", "network delay"]},
}
RCAEVAL_TASK = {
    "benchmark": "rcaeval",
    "scenario": "online-boutique",
    "case": "cartservice_cpu_1",
    "instruction": "A failure occurred in the online boutique. Find the root cause service.",
    "candidates": {"services": ["cartservice", "checkoutservice", "frontend"]},
}
ANSWER = {"occurrence_datetime": "2020-04-11 00:05:00", "component": "docker_003", "reason": "CPU fault"}
EXPECTED_PREDICTION = '{"1": {"root cause occurrence datetime": "2020-04-11 00:05:00", "root cause component": "docker_003", "root cause reason": "CPU fault"}}'
TOOL_KEYS = {"at", "type", "step", "id", "name", "input", "output", "isError", "seconds"}


def submit(**answer: Any) -> dict[str, Any]:
    return tool_use("submit", answer)


class Run:
    def __init__(self, summary: dict[str, Any], out: Path, cwd: Path, mock: MockApi):
        self.summary = summary
        self.out = out
        self.cwd = cwd
        self.requests = [request.body for request in mock.requests]
        self.headers = [request.headers for request in mock.requests]
        self.paths = [request.path for request in mock.requests]
        self.events = [json.loads(line) for line in (out / "trajectory.jsonl").read_text().splitlines()]

    def prediction(self) -> str | None:
        path = self.out / "prediction.json"
        return path.read_text() if path.exists() else None

    def tools(self) -> list[dict[str, Any]]:
        return [event for event in self.events if event["type"] == "tool"]


class RunTaskTest(unittest.TestCase):
    def run_task(
        self,
        replies: list[Reply],
        task: dict[str, Any] = OPENRCA_TASK,
        limits: Limits = LIMITS,
        **config: Any,
    ) -> Run:
        mock = MockApi(replies).start()
        self.addCleanup(mock.close)
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        out, cwd = Path(work.name, "out"), Path(work.name, "tmp")
        out.mkdir()
        cwd.mkdir()
        settings = {
            "model": "claude-sonnet-5",
            "effort": "medium",
            "base_url": mock.url,
            "api_key": "task-token",
            "budget_usd": None,
            "timeout_seconds": None,
            "seed": "7",
            **config,
        }
        env = shell_environment({**os.environ, "ANTHROPIC_API_KEY": "secret", "EVORCA_MODEL": "x"})
        summary = run_task(task, Config(**settings), out, str(cwd), env, limits)
        return Run(summary, out, cwd, mock)

    def test_writes_the_submitted_openrca_answer_and_its_trajectory(self) -> None:
        run = self.run_task(
            [
                message([*thought("Look at the data."), bash_call("echo hello; env | grep -c -E '^(ANTHROPIC|EVORCA)_' || true")]),
                message([submit(root_causes=[ANSWER])]),
            ]
        )
        self.assertEqual(run.prediction(), EXPECTED_PREDICTION)
        self.assertEqual(
            {key: run.summary[key] for key in ("stopCause", "answer", "wrapUp", "terminationReason", "steps", "turns")},
            {
                "stopCause": "submitted",
                "answer": "submitted",
                "wrapUp": None,
                "terminationReason": "submit",
                "steps": 2,
                "turns": 2,
            },
        )
        self.assertEqual(run.summary["usage"]["output_tokens"], 200)
        self.assertAlmostEqual(run.summary["estimatedCostUsd"], 2 * (10 * 2 + 100 * 10) / 1e6)
        self.assertEqual(json.loads((run.out / "summary.json").read_text()), run.summary)

        self.assertEqual(
            [event["type"] for event in run.events],
            ["task", "user", "response", "tool", "user", "response", "tool"],
        )
        task = run.events[0]
        self.assertEqual(task["task"], OPENRCA_TASK)
        self.assertEqual((task["model"], task["effort"]), ("claude-sonnet-5", "medium"))
        self.assertEqual(task["promptSha256"], run.summary["promptSha256"])
        self.assertIn(OPENRCA_TASK["instruction"], run.events[1]["text"])
        self.assertEqual(run.events[2]["turn"], 1)
        self.assertEqual(run.events[2]["message"]["content"][2]["name"], "bash")
        bash, answer = run.tools()
        self.assertEqual(set(bash), TOOL_KEYS | {"end"})
        self.assertEqual(
            {key: bash[key] for key in ("step", "name", "output", "isError", "end")},
            {"step": 1, "name": "bash", "output": "hello\n0\n", "isError": False, "end": {"kind": "finished", "exitCode": 0}},
        )
        self.assertEqual(bash["id"], run.events[2]["message"]["content"][2]["id"])
        self.assertEqual(set(answer), TOOL_KEYS)
        self.assertEqual((answer["step"], answer["name"], answer["isError"]), (2, "submit", False))
        self.assertEqual(answer["input"], {"root_causes": [ANSWER]})

    def test_sends_the_effort_without_beta_or_streaming_and_marks_the_cache(self) -> None:
        run = self.run_task([message([bash_call("true")]), message([submit(root_causes=[ANSWER])])])
        self.assertEqual(run.paths, ["/v1/messages", "/v1/messages"])
        for headers, body in zip(run.headers, run.requests):
            self.assertEqual(headers.get("x-api-key"), "task-token")
            self.assertNotIn("anthropic-beta", {name.lower() for name in headers})
            self.assertEqual(body["model"], "claude-sonnet-5")
            self.assertEqual(body["output_config"], {"effort": "medium"})
            self.assertEqual(body["thinking"]["type"], "adaptive")
            self.assertFalse(body["stream"])
            self.assertEqual(body["max_tokens"], LIMITS.max_tokens)
            self.assertEqual(body["system"][0]["cache_control"], {"type": "ephemeral"})
            self.assertEqual(body["messages"][-1]["content"][-1]["cache_control"], {"type": "ephemeral"})
            self.assertEqual([tool["name"] for tool in body["tools"]], ["bash", "submit"])
        first, second = run.requests
        self.assertEqual(without_cache_marks(second["messages"][: len(first["messages"])]), without_cache_marks(first["messages"]))
        self.assertIn("docker_003", json.dumps(second["tools"][1]["input_schema"]))

    def test_writes_the_rcaeval_ranking(self) -> None:
        run = self.run_task(
            [message([submit(ranking=["checkoutservice", "cartservice"])])],
            task=RCAEVAL_TASK,
        )
        self.assertEqual(json.loads(run.prediction() or "null"), {"ranking": ["checkoutservice", "cartservice"]})
        self.assertEqual(run.summary["stopCause"], "submitted")
        schema = json.dumps(run.requests[0]["tools"][1]["input_schema"])
        for service in RCAEVAL_TASK["candidates"]["services"]:
            self.assertIn(service, schema)

    def test_keeps_the_valid_fields_of_a_rejected_answer_when_the_budget_is_spent(self) -> None:
        rejected = {**ANSWER, "occurrence_datetime": "11 April 2020"}
        run = self.run_task(
            [message([submit(root_causes=[rejected])]), error(403, "evorca_budget_exhausted")],
        )
        self.assertEqual(
            json.loads(run.prediction() or "null"),
            {"1": {"root cause component": "docker_003", "root cause reason": "CPU fault"}},
        )
        self.assertEqual((run.summary["stopCause"], run.summary["answer"]), ("budget-exhausted", "partial"))
        self.assertEqual(run.summary["error"]["errorType"], "evorca_budget_exhausted")
        [tool] = run.tools()
        self.assertEqual((tool["step"], tool["isError"]), (1, True))
        self.assertTrue(tool["output"].startswith("Execution error in submit:"))
        self.assertEqual(run.events[-1]["type"], "api-error")
        self.assertEqual(run.events[-1]["status"], 403)

    def test_writes_no_prediction_when_the_budget_is_spent_before_an_answer(self) -> None:
        run = self.run_task([error(403, "evorca_budget_exhausted")])
        self.assertIsNone(run.prediction())
        self.assertEqual((run.summary["stopCause"], run.summary["answer"]), ("budget-exhausted", "none"))
        self.assertEqual(run.summary["turns"], 0)

    def test_asks_for_the_answer_at_the_soft_budget_without_running_the_command(self) -> None:
        run = self.run_task(
            [message([bash_call("touch ran")]), message([submit(root_causes=[ANSWER])])],
            budget_usd=0.001,
        )
        self.assertFalse((run.cwd / "ran").exists())
        self.assertEqual(run.requests[1]["tool_choice"], {"type": "tool", "name": "submit"})
        self.assertEqual(run.prediction(), EXPECTED_PREDICTION)
        self.assertEqual(
            {key: run.summary[key] for key in ("stopCause", "wrapUp", "terminationReason", "steps")},
            {"stopCause": "submitted", "wrapUp": "budget", "terminationReason": "forced_submit", "steps": 1},
        )
        bash = run.tools()[0]
        self.assertEqual((bash["step"], bash["isError"]), (None, True))

    def test_asks_for_the_answer_after_the_last_turn(self) -> None:
        limits = Limits(max_iters=2, command_timeout_seconds=10, output_chars=2_000, max_tokens=1_000)
        run = self.run_task(
            [message([bash_call("true")]), message([bash_call("true")]), message([submit(root_causes=[ANSWER])])],
            limits=limits,
        )
        self.assertNotIn("tool_choice", run.requests[1])
        self.assertEqual(run.requests[2]["tool_choice"], {"type": "tool", "name": "submit"})
        self.assertEqual(
            {key: run.summary[key] for key in ("stopCause", "wrapUp", "terminationReason", "turns", "steps")},
            {"stopCause": "submitted", "wrapUp": "steps", "terminationReason": "forced_submit", "turns": 3, "steps": 3},
        )


def without_cache_marks(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: without_cache_marks(item) for key, item in value.items() if key != "cache_control"}
    if isinstance(value, list):
        return [without_cache_marks(item) for item in value]
    return value


if __name__ == "__main__":
    unittest.main()
