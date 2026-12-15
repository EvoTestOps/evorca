"""GEPA's optimize loop for `evorca optimize --method=gepa`.

The evorca command starts this script in the environment that uv.lock pins,
with the path of a JSON file of settings. It runs `gepa.optimize` from GEPA
0.1.4 with its defaults, except where the settings say otherwise, and asks the
command for every evaluation and every reflection: it writes one JSON request
per line to the standard output that it started with, and reads one JSON reply
per line from the standard input. GEPA's own prints go to the standard error.

A reply with `stop` means that a budget refused the request, so the script
ends GEPA's loop and reports `stopped`. At the end it reports `done`.
"""

import json
import os
import sys

channel = os.fdopen(os.dup(1), "w", buffering=1)
os.dup2(2, 1)
sys.stdout = sys.stderr

import gepa  # noqa: E402
from gepa.core.adapter import EvaluationBatch  # noqa: E402


class Stop(Exception):
    """A budget of the evorca command refused a request."""


def send(message):
    channel.write(json.dumps(message) + "\n")
    channel.flush()


def call(message):
    send(message)
    line = sys.stdin.readline()
    if not line:
        raise SystemExit("The evorca command closed the channel.")
    reply = json.loads(line)
    if "stop" in reply:
        raise Stop(reply["stop"])
    return reply


class Adapter:
    """Evaluates a candidate through the evorca command, and passes the
    command's record of each task to GEPA's reflection as it is."""

    propose_new_texts = None

    def evaluate(self, batch, candidate, capture_traces=False):
        reply = call(
            {
                "type": "evaluate",
                "candidate": candidate,
                "items": list(batch),
                "captureTraces": capture_traces,
            }
        )
        results = reply["results"]
        return EvaluationBatch(
            outputs=[result["output"] for result in results],
            scores=[result["score"] for result in results],
            trajectories=[result["record"] for result in results] if capture_traces else None,
            num_metric_calls=reply["paid"],
        )

    def make_reflective_dataset(self, candidate, eval_batch, components_to_update):
        return {component: list(eval_batch.trajectories or []) for component in components_to_update}


def reflect(prompt):
    if not isinstance(prompt, str):
        raise TypeError("The reflection prompt is not text.")
    return call({"type": "reflect", "prompt": prompt})["text"]


def budget_spent(state):
    return call({"type": "remaining"})["spent"]


def plain(value):
    """The part of a callback's event that JSON holds briefly: numbers, short
    text, and lists and maps of those. A candidate stays whole, so the command
    can tell which one it is."""
    if isinstance(value, bool | int | float) or value is None:
        return value
    if isinstance(value, str):
        return value if len(value) <= 500 else None
    if isinstance(value, list | tuple):
        items = [plain(item) for item in value]
        return items if all(item is not None for item in items) else None
    if isinstance(value, dict):
        items = {str(key): plain(item) for key, item in value.items()}
        return items if all(item is not None for item in items.values()) else None
    return None


class Events:
    """Sends GEPA's callback events that say what the loop decided."""

    def __getattr__(self, name):
        if not name.startswith("on_"):
            raise AttributeError(name)

        def notify(event):
            fields = {}
            for key, value in dict(event).items():
                if key in ("candidate", "parent_candidate"):
                    fields[key] = value
                elif (kept := plain(value)) is not None:
                    fields[key] = kept
            send({"type": "event", "name": name, **fields})

        return notify


def main():
    with open(sys.argv[1]) as file:
        settings = json.load(file)
    try:
        result = gepa.optimize(
            seed_candidate=settings["seed"],
            trainset=settings["train"],
            valset=settings["validation"],
            adapter=Adapter(),
            reflection_lm=reflect,
            reflection_minibatch_size=settings["minibatch"],
            stop_callbacks=[budget_spent],
            run_dir=settings["runDir"],
            callbacks=[Events()],
            track_best_outputs=False,
            seed=settings["seedValue"],
            raise_on_exception=True,
        )
    except Stop as stop:
        send({"type": "stopped", "reason": str(stop)})
        return
    send({"type": "done", "best": result.best_idx})


if __name__ == "__main__":
    main()
