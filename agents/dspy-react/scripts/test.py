"""`pnpm --filter @evorca/agent-dspy-react test` runs the agent's tests with
the Python packages that `requirements.txt` pins. The environment lives in
`.cache/agent-dspy-react/venv/` at the repository root, outside the agent's
folder, whose hash names the image, and it is made again when
`requirements.txt` changes. The tests write no bytecode into the folder for
the same reason.
"""

import hashlib
import os
import shutil
import subprocess
import sys
from pathlib import Path

agent = Path(__file__).resolve().parent.parent
requirements = agent / "requirements.txt"
venv = agent.parent.parent / ".cache" / "agent-dspy-react" / "venv"
stamp = venv / "requirements.sha256"
python = venv / "bin" / "python"

digest = hashlib.sha256(requirements.read_bytes()).hexdigest()
if not stamp.exists() or stamp.read_text() != digest:
    shutil.rmtree(venv, ignore_errors=True)
    subprocess.run([sys.executable, "-m", "venv", str(venv)], check=True)
    pip = [str(python), "-m", "pip", "install", "--quiet", "--disable-pip-version-check"]
    subprocess.run([*pip, "--require-hashes", "-r", str(requirements)], check=True)
    stamp.write_text(digest)

env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "LITELLM_LOCAL_MODEL_COST_MAP": "true"}
os.chdir(agent)
os.execve(python, [str(python), "-m", "unittest", "discover", "-s", "test", *sys.argv[1:]], env)
