"""Prints the accuracy of the bank baseline of 2026-12-08 from its two runs.

The first run covers all 136 tasks, and 42 of them, rows 77 to 118, got no
answer while the model API was unreachable. The second run ran those 42 rows
again. This script takes each row's score from the second run if it has one,
and from the first run otherwise.

    python3 results/openrca/bank/merge.py
"""

import json
from pathlib import Path

HERE = Path(__file__).parent


def scores(run: str) -> dict[int, float]:
    with open(HERE / run / "scores.json", encoding="utf-8") as file:
        return {entry["row"]: entry["score"] for entry in json.load(file)["scores"]}


merged = {**scores("20261208T080435Z-react"), **scores("20261208T171151Z-react")}
tasks = len(merged)
strict = sum(1 for score in merged.values() if score == 1) / tasks
partial = sum(merged.values()) / tasks
print(f"{tasks} tasks, strict {100 * strict:.2f}%, partial {100 * partial:.2f}%")
