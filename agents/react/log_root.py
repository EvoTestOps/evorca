"""Writes the logs of one day as a log root that the LogLead tools read.

The telemetry keeps a day's logs in CSV files with the columns log_id,
timestamp, cmdb_id, log_name, and value. LogLead compares folders of plain log
files. This script writes one folder per time slice, named by the slice's start
and end in UTC+8 as HHMM-HHMM, and in it one file per component and log name,
with one log message per line in time order.

    python3 /agent/log_root.py --day /data/2021_03_04 --from 13:00 --to 15:30 --out /tmp/logs

It runs from a writable folder, because DuckDB spills what does not fit in its
memory to .tmp/ in the working directory.
"""

import argparse
import re
import shutil
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import duckdb

UTC8 = timezone(timedelta(hours=8))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--day", required=True, help="a day's telemetry folder, such as /data/2021_03_04")
    parser.add_argument("--from", dest="start", required=True, help="start of the period in UTC+8, HH:MM")
    parser.add_argument("--to", dest="end", required=True, help="end of the period in UTC+8, HH:MM")
    parser.add_argument("--slice-minutes", type=int, default=30, help="length of one slice, 30 by default")
    parser.add_argument("--files", help="only these log files of the day, by name without .csv, separated by commas")
    parser.add_argument("--out", required=True, help="the folder to write, which must not exist")
    parser.add_argument("--max-mb", type=int, default=300, help="stop when the output passes this size")
    args = parser.parse_args()

    day = Path(args.day)
    found = sorted((day / "log").glob("*.csv"))
    if not found:
        print(f"{day} has no log files, so LogLead does not apply to it.", file=sys.stderr)
        return 1
    wanted = None if args.files is None else set(args.files.split(","))
    files = [str(path) for path in found if wanted is None or path.stem in wanted]
    if not files:
        print(f"--files names none of {', '.join(path.stem for path in found)}.", file=sys.stderr)
        return 1
    out = Path(args.out)
    if out.exists():
        print(f"{out} exists. Name a new folder, or remove it first.", file=sys.stderr)
        return 1
    if args.slice_minutes < 1:
        print("--slice-minutes takes a whole number of minutes, 1 or more.", file=sys.stderr)
        return 1
    try:
        date = datetime.strptime(day.name, "%Y_%m_%d").replace(tzinfo=UTC8)
        start = date + to_offset(args.start)
        end = date + to_offset(args.end)
    except ValueError as error:
        print(f"Cannot read the day or the period: {error}", file=sys.stderr)
        return 1
    if end <= start:
        print("--to must be later than --from.", file=sys.stderr)
        return 1

    seconds = args.slice_minutes * 60
    first = int(start.timestamp())
    connection = duckdb.connect()
    connection.execute("SET memory_limit = '768MB'")
    connection.execute("SET preserve_insertion_order = false")
    rows = connection.execute(
        """
        SELECT (seconds - ?) // ? AS slice, cmdb_id, log_name, value
        FROM (
          SELECT CASE WHEN timestamp > 100000000000 THEN timestamp // 1000 ELSE timestamp END AS seconds,
                 cmdb_id, log_name, value
          FROM read_csv(?, union_by_name = true)
        )
        WHERE seconds >= ? AND seconds < ?
        ORDER BY slice, cmdb_id, log_name, seconds
        """,
        [first, seconds, files, first, int(end.timestamp())],
    )

    limit = args.max_mb * 1024 * 1024
    written = 0
    lines = 0
    folders: dict[str, int] = {}
    names: set[str] = set()
    current = None
    handle = None
    try:
        while batch := rows.fetchmany(50_000):
            for slice_index, component, log_name, value in batch:
                begins = start + timedelta(seconds=slice_index * seconds)
                ends = min(begins + timedelta(seconds=seconds), end)
                folder = f"{begins:%H%M}-{ends:%H%M}"
                name = f"{safe(component)}.{safe(log_name)}.log"
                if (folder, name) != current:
                    if handle is not None:
                        handle.close()
                    (out / folder).mkdir(parents=True, exist_ok=True)
                    handle = open(out / folder / name, "w", encoding="utf-8")
                    current = (folder, name)
                    names.add(name)
                line = " ".join(str(value).splitlines()) + "\n"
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
            f"Choose a shorter period, or fewer log files with --files (this day has {', '.join(path.stem for path in found)}). "
            "Files in /tmp count toward your memory.",
            file=sys.stderr,
        )
        return 1
    if lines == 0:
        print("No log line falls in this period, so nothing was written.", file=sys.stderr)
        return 1
    print(f"Wrote {lines} log lines, {written / 1024 / 1024:.1f} MB, to {out}.")
    print(f"{len(folders)} folders, one per {args.slice_minutes} minutes, named by start and end time in UTC+8:")
    for folder in sorted(folders):
        print(f"  {folder}  {folders[folder]} lines")
    print(f"{len(names)} file names, <component>.<log name>.log: {', '.join(sorted(names)[:40])}")
    return 0


def to_offset(text: str) -> timedelta:
    hours, minutes = text.split(":")
    offset = timedelta(hours=int(hours), minutes=int(minutes))
    if not timedelta(0) <= offset <= timedelta(hours=24):
        raise ValueError(f"{text} is not a time of day")
    return offset


def safe(name: object) -> str:
    return re.sub(r"[^A-Za-z0-9_-]+", "_", str(name))


if __name__ == "__main__":
    sys.exit(main())
