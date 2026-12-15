import { describe, expect, it } from "vitest";
import { driftRules } from "./drift.js";
import { classify, Session, type ToolEvent } from "./steps.js";

const bash = (command: string, skills?: ToolEvent["skills"]): ToolEvent => ({
  name: "bash",
  input: { command },
  ...(skills === undefined ? {} : { skills }),
});
const logLead = (tool: string, input: unknown = {}): ToolEvent => ({
  name: `loglead_${tool}`,
  input,
});

async function classifyAll(benchmark: "openrca" | "rcaeval", events: readonly ToolEvent[]) {
  const rules = driftRules[benchmark];
  if (rules === undefined) throw new Error(benchmark);
  const session = new Session(rules.logPaths);
  const steps = [];
  for (const event of events) steps.push(await classify(event, session));
  return steps.map((step) => `${step.kind} ${step.logs}`);
}

describe("classify on OpenRCA", () => {
  it("counts a LogLead tool that reads logs, and not one that keeps house", async () => {
    expect(
      await classifyAll("openrca", [
        logLead("open_log_root", { path: "/tmp/logs" }),
        logLead("list_log_roots"),
        logLead("anomaly_folder_content", { session_id: "s" }),
      ]),
    ).toEqual([
      "loglead:open_log_root loglead",
      "loglead:list_log_roots none",
      "loglead:anomaly_folder_content loglead",
    ]);
  });

  it("counts a bash command that reads a log file, and not one that lists the log folder", async () => {
    expect(
      await classifyAll("openrca", [
        bash("grep -c ERROR /data/2021_03_04/log/log_service.csv"),
        bash("head -3 /data/2021_03_04/log/log_service.csv | cut -d, -f2"),
        bash("ls -la /data/2021_03_04/log/ && du -sh /data/2021_03_04/log/log_service.csv"),
        bash("wc -l < /data/2021_03_04/log/log_service.csv"),
        bash("head -3 /data/2021_03_04/metric/metric_app.csv"),
      ]),
    ).toEqual(["grep bash", "read bash", "list none", "text bash", "read none"]);
  });

  it("reads Python and DuckDB code for imports and log paths", async () => {
    expect(
      await classifyAll("openrca", [
        bash(
          `cd /tmp && python3 -c "import duckdb; duckdb.sql(\\"SELECT * FROM read_csv('/data/2021_03_04/log/log_service.csv')\\").show()"`,
        ),
        bash(
          "python3 - <<'EOF'\nimport pandas as pd\nprint(pd.read_csv('/data/2021_03_04/metric/metric_app.csv').shape)\nEOF",
        ),
        bash(`duckdb -c "SELECT count(*) FROM '/data/2021_03_04/log/log_service.csv'"`),
      ]),
    ).toEqual(["python+duckdb bash", "python+pandas none", "duckdb bash"]);
  });

  it("follows the log root that the provided script writes, and a cd into the log folder", async () => {
    expect(
      await classifyAll("openrca", [
        bash(
          "cd /tmp && python3 /agent/log_root.py --day /data/2021_03_04 --from 13:00 --to 16:00 --out /tmp/logs_0304",
        ),
        bash("head -5 /tmp/logs_0304/1430/Tomcat01.gc.log"),
        bash("ls /tmp/logs_0304/1430"),
        bash("cd /data/2021_03_04/log && grep -c ERROR log_service.csv"),
        bash("sh -c 'tail -n 2 /data/2021_03_05/log/log_service.csv'"),
      ]),
    ).toEqual(["log-root none", "read bash", "list none", "grep bash", "read bash"]);
  });

  it("knows a script's source from the heredoc that wrote it, and not otherwise", async () => {
    expect(
      await classifyAll("openrca", [
        bash(
          "cat > /tmp/count.py <<'EOF'\nimport pandas as pd\ndf = pd.read_csv('/data/2021_03_04/log/log_service.csv')\nEOF",
        ),
        bash("cd /tmp && python3 count.py"),
        bash("python3 /tmp/other.py"),
        bash("python3 /tmp/other.py /data/2021_03_04/log/log_service.csv"),
      ]),
    ).toEqual(["write none", "python+pandas bash", "python unknown", "python bash"]);
  });

  it("reads a skill's recorded source, and keeps it by SHA-256 once the text is not repeated", async () => {
    const reader = {
      path: "peek.py",
      sha256: "a",
      text: "import sys\nprint(open('/data/2021_03_04/log/log_service.csv').read(100))\n",
    };
    const leadCode = { path: "lead.py", sha256: "b", text: "from loglead import LogLead\n" };
    expect(
      await classifyAll("openrca", [
        bash("python3 /skills/peek.py", [reader, leadCode]),
        bash("python3 /skills/peek.py", [{ path: "peek.py", sha256: "a" }]),
        bash("python3 /skills/lead.py /tmp/logs"),
        bash("python3 /skills/unseen.py"),
        bash("python3 /skills/unseen.py /data/2021_03_04/log/log_service.csv"),
      ]),
    ).toEqual(["skill bash", "skill bash", "skill code", "skill unknown", "skill bash"]);
  });

  it("calls a command that the parser cannot read unparsed and unknown", async () => {
    expect(await classifyAll("openrca", [bash('grep "unclosed /data/x/log/a.csv')])).toEqual([
      "unparsed unknown",
    ]);
  });
});

describe("classify on RCAEval", () => {
  it("counts reads of logs.parquet and of the log root, and not of the other files", async () => {
    expect(
      await classifyAll("rcaeval", [
        bash(
          `cd /tmp && python3 -c "import duckdb; print(duckdb.sql(\\"SELECT * FROM read_parquet('/data/logs.parquet') LIMIT 3\\").fetchall())"`,
        ),
        bash(
          `python3 -c "import duckdb; print(duckdb.sql(\\"SELECT * FROM read_parquet('/data/metrics.parquet') LIMIT 3\\").fetchall())"`,
        ),
        bash("cd /tmp && python3 /agent/rcaeval_log_root.py --from 1 --to 2 --out /tmp/logs"),
        bash("grep -l error /tmp/logs/*/*.log"),
        bash("ls -la /data/logs.parquet"),
      ]),
    ).toEqual([
      "python+duckdb bash",
      "python+duckdb none",
      "log-root none",
      "grep bash",
      "list none",
    ]);
  });
});
