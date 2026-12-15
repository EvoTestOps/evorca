"""The `dspy-react` agent: DSPy's ReAct with a bash tool over the telemetry and
a `submit` tool for the answer, with no memory between tasks.

The image runs `python -m agent`. It reads the task from `/task.json` and its
settings from the environment, investigates the telemetry in `/data`, and
writes three files to `/out`: `prediction.json`, the answer in the
benchmark's format, if it has one; `trajectory.jsonl`, one line per event as
it happens; and `summary.json`, how the task ended and what it cost. The
process exits with 0 whenever the loop ends, with or without an answer, and
with 1 only if the agent itself fails.

The environment:
- `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY`, the Messages API and its key.
- `EVORCA_MODEL`, `claude-sonnet-5` by default, and `EVORCA_EFFORT`, `high`
  by default.
- `EVORCA_TASK_BUDGET_USD`, if set: the agent asks for the answer at 80% of it.
- `EVORCA_TASK_TIMEOUT_SECONDS`, if set: the agent asks for the answer at 80% of it.
- `EVORCA_SEED`, which the summary records. The model takes no seed.
"""

import json
import os
import sys
import traceback
from pathlib import Path

from .run import read_config, run_task, shell_environment

try:
    summary = run_task(
        json.loads(Path("/task.json").read_text()),
        read_config(os.environ),
        Path("/out"),
        "/tmp",
        shell_environment(os.environ),
    )
    print(
        f"{summary['stopCause']}, {summary['answer']} answer, {summary['steps']} steps, "
        f"{summary['turns']} turns, ${summary['estimatedCostUsd']:.4f}"
    )
except Exception as error:
    traceback.print_exc()
    Path("/out/summary.json").write_text(json.dumps({"stopCause": "crashed", "error": str(error)}, indent=2) + "\n")
    sys.exit(1)
