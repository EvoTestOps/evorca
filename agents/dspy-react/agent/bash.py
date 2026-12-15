"""The bash session behind the `bash` tool, a port of the `react` agent's
`src/bash.ts`. One bash process runs the model's commands one at a time, so
the working directory, variables, and functions persist between calls.

Each command runs through `eval` with stdin from `/dev/null`, so a syntax error
or a command that reads stdin cannot swallow what follows. After the command,
bash prints a marker with a random nonce and the exit status, and the output
ends where the marker starts. stderr goes to stdout, in order.

A command that runs past the timeout kills the session's whole process group,
and so does a restart. The next command then starts a new session. Output
longer than the limit keeps its start and its end around a note.
"""

import codecs
import os
import secrets
import select
import signal
import subprocess
import time
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

CommandEnd = dict[str, Any]
"""How a command ended, in the `react` agent's shape: `{"kind": "finished",
"exitCode": n}`, `{"kind": "timeout"}`, or `{"kind": "session-exit", "code":
n}` when the shell itself exited, as after `exit`."""


@dataclass(frozen=True)
class CommandResult:
    """What a command printed, cut to the output limit, and how it ended."""

    output: str
    end: CommandEnd


class BashSession:
    """A persistent bash session. It starts a shell on the first command."""

    def __init__(self, cwd: str, env: Mapping[str, str], timeout_seconds: float, output_chars: int):
        self._cwd = cwd
        self._env = dict(env)
        self._timeout = timeout_seconds
        self._limit = output_chars
        self._shell: _Shell | None = None

    def run(self, command: str) -> CommandResult:
        """Runs `command` in the session and returns its output and how it ended."""
        if self._shell is None:
            self._shell = _Shell(self._cwd, self._env)
        result = self._shell.run(command, self._timeout, self._limit)
        if result.end["kind"] != "finished":
            self.restart()
        return result

    def restart(self) -> None:
        """Ends the session. The next command starts a new one."""
        if self._shell is not None:
            self._shell.kill()
        self._shell = None


class _Shell:
    def __init__(self, cwd: str, env: dict[str, str]):
        self._marker = f"__evorca_{secrets.token_hex(12)}__"
        self._process = subprocess.Popen(
            ["bash", "--noprofile", "--norc"],
            cwd=cwd,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        # A runaway command should be the out-of-memory victim, not the agent.
        self._write("{ echo 1000 > /proc/self/oom_score_adj; } 2>/dev/null\n")

    def _write(self, text: str) -> bool:
        stdin = self._process.stdin
        if stdin is None:
            return False
        try:
            stdin.write(text.encode())
            stdin.flush()
            return True
        except (BrokenPipeError, OSError):
            return False

    def run(self, command: str, timeout: float, limit: int) -> CommandResult:
        capture = _Capture(limit, f"\n{self._marker} ")
        quoted = "'" + command.replace("'", "'\\''") + "'"
        script = f"eval {quoted} < /dev/null\nprintf '\\n%s %d\\n' {self._marker} \"$?\"\n"
        if not self._write(script):
            return CommandResult("", {"kind": "session-exit", "code": self._process.poll()})
        stdout = self._process.stdout
        assert stdout is not None
        fd = stdout.fileno()
        decoder = codecs.getincrementaldecoder("utf-8")("replace")
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return CommandResult(capture.output(), {"kind": "timeout"})
            ready, _, _ = select.select([fd], [], [], remaining)
            if not ready:
                continue
            chunk = os.read(fd, 65536)
            if not chunk:
                code = self._process.wait()
                return CommandResult(capture.output(), {"kind": "session-exit", "code": code})
            exit_code = capture.push(decoder.decode(chunk))
            if exit_code is not None:
                return CommandResult(capture.output(), {"kind": "finished", "exitCode": exit_code})

    def kill(self) -> None:
        try:
            os.killpg(self._process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        self._process.wait()
        for pipe in (self._process.stdin, self._process.stdout):
            if pipe is not None:
                pipe.close()


class _Capture:
    """Collects a command's output until the end marker. It never holds more
    than a few times the output limit: past that it drops the middle, keeping
    the start, the end, and a count of what it dropped."""

    def __init__(self, limit: int, end_marker: str):
        self._limit = limit
        self._end_marker = end_marker
        self._text = ""
        self._dropped = 0

    def push(self, chunk: str) -> int | None:
        """Adds a chunk of output. Returns the exit status once the marker line is complete."""
        self._text += chunk
        at = self._text.find(self._end_marker)
        if at >= 0:
            start = at + len(self._end_marker)
            newline = self._text.find("\n", start)
            if newline < 0:
                return None
            exit_code = int(self._text[start:newline])
            self._text = self._text[:at]
            return exit_code
        if len(self._text) > 4 * self._limit:
            half = self._limit // 2
            tail = half + len(self._end_marker) + 16
            self._dropped += len(self._text) - half - tail
            self._text = self._text[:half] + self._text[-tail:]
        return None

    def output(self) -> str:
        """The output so far, with its middle replaced by a note if it is longer than the limit."""
        total = len(self._text) + self._dropped
        if total <= self._limit:
            return self._text
        half = self._limit // 2
        omitted = total - 2 * half
        return f"{self._text[:half]}\n\n[... {omitted} characters omitted ...]\n\n{self._text[-half:]}"


def describe(result: CommandResult, timeout_seconds: float) -> str:
    """Formats a command's result as the text of its tool result, with a note
    when the command failed, timed out, or ended the session."""
    output, end = result.output, result.end

    def note(text: str) -> str:
        separator = "" if output == "" or output.endswith("\n") else "\n"
        return f"{output}{separator}[{text}]"

    if end["kind"] == "finished":
        if end["exitCode"] != 0:
            return note(f"exit code {end['exitCode']}")
        return output if output != "" else "(no output)"
    if end["kind"] == "timeout":
        return note(
            f"The command ran longer than {timeout_seconds:g} seconds and was stopped. The bash"
            " session restarted: its working directory and variables are lost, but files remain."
        )
    return note(f"The bash session exited with code {end['code']}. The next command starts a new session.")
