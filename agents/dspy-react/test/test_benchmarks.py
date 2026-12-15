import unittest

from agent import openrca, rcaeval
from agent.benchmarks import load_task

OPENRCA = {"scenario": "bank", "row": 0, "taskIndex": "task_1", "instruction": "A failure occurred."}
CANDIDATES = openrca.Candidates(components=("apache01", "Tomcat01"), reasons=("high CPU usage",))


class LoadTaskTest(unittest.TestCase):
    def test_reads_a_task_without_a_benchmark_as_openrca(self) -> None:
        benchmark, task = load_task(OPENRCA)
        self.assertIs(benchmark.parse, openrca.parse)
        self.assertEqual(task, openrca.Task("bank", 0, "task_1", "A failure occurred.", None))

    def test_reads_an_rcaeval_task(self) -> None:
        value = {
            "benchmark": "rcaeval",
            "scenario": "train-ticket",
            "case": "ts-auth-service_mem_2",
            "instruction": "Find the root cause service.",
            "candidates": {"services": ["ts-auth-service", "ts-order-service"]},
        }
        benchmark, task = load_task(value)
        self.assertIs(benchmark.parse, rcaeval.parse)
        self.assertEqual(task.services, ("ts-auth-service", "ts-order-service"))

    def test_refuses_an_unknown_benchmark_and_a_broken_task(self) -> None:
        for value in (
            [],
            {**OPENRCA, "benchmark": "aiopslab"},
            {**OPENRCA, "taskIndex": "task_8"},
            {**OPENRCA, "scenario": "unknown"},
            {**OPENRCA, "candidates": {"components": ["a"]}},
            {"benchmark": "rcaeval", "scenario": "s", "case": "c", "instruction": "i", "candidates": {"services": []}},
        ):
            with self.subTest(value=value), self.assertRaises(ValueError):
                load_task(value)


class OpenRcaPredictionTest(unittest.TestCase):
    def task(self, task_index: str = "task_7") -> openrca.Task:
        return openrca.Task("bank", 0, task_index, "A failure occurred.", CANDIDATES)

    def test_writes_the_fields_in_the_order_that_the_evaluator_reads(self) -> None:
        answer = {
            "root_causes": [
                {"reason": "high CPU usage", "component": "Tomcat01", "occurrence_datetime": "2021-03-04 14:57:00"},
                {"occurrence_datetime": None, "component": "apache01", "reason": None},
            ]
        }
        self.assertEqual(
            list(openrca.prediction(self.task(), answer)["1"]),
            ["root cause occurrence datetime", "root cause component", "root cause reason"],
        )
        self.assertEqual(openrca.prediction(self.task(), answer)["2"], {"root cause component": "apache01"})

    def test_drops_invalid_fields_and_returns_none_without_a_valid_one(self) -> None:
        answer = {"root_causes": [{"occurrence_datetime": "2021-02-30 10:00:00", "component": "web01", "reason": "high CPU usage"}]}
        self.assertEqual(openrca.prediction(self.task(), answer), {"1": {"root cause reason": "high CPU usage"}})
        self.assertIsNone(openrca.prediction(self.task(), {"root_causes": [{"component": "web01"}]}))
        self.assertIsNone(openrca.prediction(self.task(), {}))


class RcaEvalPredictionTest(unittest.TestCase):
    def test_keeps_the_first_mention_of_each_candidate(self) -> None:
        task = rcaeval.Task("s", "c", "i", ("a", "b", "c"))
        self.assertEqual(rcaeval.prediction(task, {"ranking": ["b", "x", "b", "a"]}), {"ranking": ["b", "a"]})
        self.assertIsNone(rcaeval.prediction(task, {"ranking": ["x"]}))


if __name__ == "__main__":
    unittest.main()
