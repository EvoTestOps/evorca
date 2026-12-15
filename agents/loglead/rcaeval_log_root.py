"""Writes the logs of one RCAEval case as a log root that the LogLead tools read.

A case keeps its logs in logs.parquet with the columns timestamp, in Unix
seconds, container_name, and message. LogLead compares folders of plain log
files. This script writes one folder per time slice, named by the slice's start
and end in Unix seconds as START-END, and in it one file per container, with
one log message per line in time order.

    python3 /agent/rcaeval_log_root.py --from 1705699019 --to 1705700219 --out /tmp/logs

It runs from a writable folder, because DuckDB spills what does not fit in its
memory to .tmp/ in the working directory.
"""

import argparse
import re
import shutil
import sys
from pathlib import Path

import duckdb


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--logs", default="/data/logs.parquet", help="the case's logs, /data/logs.parquet by default")
    parser.add_argument("--from", dest="start", type=int, help="start of the period in Unix seconds, the first log line by default")
    parser.add_argument("--to", dest="end", type=int, help="end of the period in Unix seconds, after the last log line by default")
    parser.add_argument("--slice-seconds", type=int, default=60, help="length of one slice, 60 by default")
    parser.add_argument("--containers", help="only these containers, separated by commas")
    parser.add_argument("--out", required=True, help="the folder to write, which must not exist")
    parser.add_argument("--max-mb", type=int, default=300, help="stop when the output passes this size")
    args = parser.parse_args()

    logs = Path(args.logs)
    if not logs.is_file():
        print(f"{logs} does not exist, so this case has no logs and LogLead does not apply to it.", file=sys.stderr)
        return 1
    out = Path(args.out)
    if out.exists():
        print(f"{out} exists. Name a new folder, or remove it first.", file=sys.stderr)
        return 1
    if args.slice_seconds < 1:
        print("--slice-seconds takes a whole number of seconds, 1 or more.", file=sys.stderr)
        return 1

    connection = duckdb.connect()
    connection.execute("SET memory_limit = '768MB'")
    connection.execute("SET preserve_insertion_order = false")
    first, last, names = connection.execute(
        "SELECT min(timestamp), max(timestamp), list(DISTINCT container_name ORDER BY container_name) FROM read_parquet(?)",
        [str(logs)],
    ).fetchall()[0]
    if first is None:
        print(f"{logs} holds no log line.", file=sys.stderr)
        return 1
    start = first if args.start is None else args.start
    end = last + 1 if args.end is None else args.end
    if end <= start:
        print("--to must be later than --from.", file=sys.stderr)
        return 1
    wanted = None if args.containers is None else args.containers.split(",")
    if wanted is not None and not set(wanted) & set(names):
        print(f"--containers names none of {', '.join(names)}.", file=sys.stderr)
        return 1

    rows = connection.execute(
        """
        SELECT (timestamp - ?) // ? AS slice, container_name, message
        FROM read_parquet(?, file_row_number = true)
        WHERE timestamp >= ? AND timestamp < ? AND (? IS NULL OR list_contains(?, container_name))
        ORDER BY slice, container_name, timestamp, file_row_number
        """,
        [start, args.slice_seconds, str(logs), start, end, wanted, wanted],
    )

    limit = args.max_mb * 1024 * 1024
    written = 0
    lines = 0
    folders: dict[str, int] = {}
    files: set[str] = set()
    current = None
    handle = None
    try:
        while batch := rows.fetchmany(50_000):
            for slice_index, container, message in batch:
                begins = start + slice_index * args.slice_seconds
                folder = f"{begins}-{min(begins + args.slice_seconds, end)}"
                name = f"{safe(container)}.log"
                if (folder, name) != current:
                    if handle is not None:
                        handle.close()
                    (out / folder).mkdir(parents=True, exist_ok=True)
                    handle = open(out / folder / name, "w", encoding="utf-8")
                    current = (folder, name)
                    files.add(name)
                line = " ".join(str(message).splitlines()) + "\n"
                handle.write(line)
                written += len(line)
                lines += 1
                folders[folder] = folders.get(folder, 0) + 1
            if written > limit:
                break
    finally:
        if handle is not None:
            handle.close()
    if written > limit:
        shutil.rmtree(out, ignore_errors=True)
        print(
            f"The logs of this period are larger than {args.max_mb} MB, so nothing was written. "
            f"Choose a shorter period, or fewer containers with --containers (this case has {', '.join(names)}). "
            "Files in /tmp count toward your memory.",
            file=sys.stderr,
        )
        return 1
    if lines == 0:
        print(f"No log line falls in this period. The logs run from {first} to {last}.", file=sys.stderr)
        return 1
    print(f"Wrote {lines} log lines, {written / 1024 / 1024:.1f} MB, to {out}.")
    print(f"{len(folders)} folders, one per {args.slice_seconds} seconds, named by start and end in Unix seconds:")
    for folder in sorted(folders):
        print(f"  {folder}  {folders[folder]} lines")
    print(f"{len(files)} files, <container>.log: {', '.join(sorted(files)[:60])}")
    return 0


def safe(name: object) -> str:
    return re.sub(r"[^A-Za-z0-9_-]+", "_", str(name))


if __name__ == "__main__":
    sys.exit(main())
