"""A scripted stand-in for the Messages API, like the `react` agent's
`test/mock-api.ts`. It answers each `POST /v1/messages` with the next scripted
reply and records each request's path, headers, and body, so a test can point
the agent at it and check what DSPy sent.

It uses only the standard library, so `python test/mock_api.py <replies.json>
<port>` also serves the replies in a JSON file, such as for the model proxy
of `evorca evaluate` through `EVORCA_UPSTREAM_URL`.
"""

import itertools
import json
import sys
import threading
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

Reply = tuple[int, dict[str, Any]]
"""One scripted reply: an HTTP status and a JSON body."""

_ids = itertools.count(1)


@dataclass
class Request:
    """A request that the mock received."""

    path: str
    headers: dict[str, str]
    body: Any


@dataclass
class MockApi:
    """A running mock at `url`, which serves `replies` in order and a 500 once they run out."""

    replies: list[Reply]
    requests: list[Request] = field(default_factory=list)
    url: str = ""
    _server: ThreadingHTTPServer | None = None

    def start(self, host: str = "127.0.0.1", port: int = 0) -> "MockApi":
        mock = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                body = self.rfile.read(int(self.headers.get("content-length", 0)))
                mock.requests.append(Request(self.path, dict(self.headers), json.loads(body or b"null")))
                served = sum(request.path == "/v1/messages" for request in mock.requests)
                if self.path != "/v1/messages":
                    status, reply = error(404, "not_found_error")
                elif served <= len(mock.replies):
                    status, reply = mock.replies[served - 1]
                else:
                    status, reply = error(500, "api_error", "No scripted reply left")
                data = json.dumps(reply).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args: Any) -> None:
                pass

        self._server = ThreadingHTTPServer((host, port), Handler)
        threading.Thread(target=self._server.serve_forever, daemon=True).start()
        self.url = f"http://{host}:{self._server.server_address[1]}"
        return self

    def close(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()


def message(content: list[dict[str, Any]], stop_reason: str = "tool_use", **usage: int) -> Reply:
    """A 200 reply with a model message of `content`. `usage` overrides 10
    input and 100 output tokens."""
    return 200, {
        "id": f"msg_{next(_ids)}",
        "type": "message",
        "role": "assistant",
        "model": "claude-sonnet-5",
        "content": content,
        "stop_reason": stop_reason,
        "stop_sequence": None,
        "usage": {
            "input_tokens": 10,
            "output_tokens": 100,
            "cache_creation_input_tokens": 0,
            "cache_read_input_tokens": 0,
            **usage,
        },
    }


def tool_use(name: str, tool_input: dict[str, Any]) -> dict[str, Any]:
    """A tool call."""
    return {"type": "tool_use", "id": f"toolu_{next(_ids)}", "name": name, "input": tool_input}


def bash_call(command: str) -> dict[str, Any]:
    """A call of the bash tool."""
    return tool_use("bash", {"command": command})


def thought(text: str) -> list[dict[str, Any]]:
    """A summarized thinking block and a text block."""
    return [{"type": "thinking", "thinking": text, "signature": "c2lnbmF0dXJl"}, {"type": "text", "text": text}]


def error(status: int, error_type: str, text: str | None = None) -> Reply:
    """An API error reply."""
    return status, {"type": "error", "error": {"type": error_type, "message": text or error_type}}


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("Usage: mock_api.py <replies.json> <port>")
    replies = [(status, body) for status, body in json.loads(open(sys.argv[1]).read())]
    mock = MockApi(replies).start(port=int(sys.argv[2]))
    print(f"Mock Messages API on {mock.url} with {len(replies)} replies", flush=True)
    threading.Event().wait()
