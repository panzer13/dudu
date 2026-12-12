"""Read bookprd's Relay traffic counters, optionally sampling the average payload rate."""

import argparse
import re
import sqlite3
import time
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path


def read_usage(db, first_month, last_month, host):
    # Include both sides of a UTC month boundary when computing a sample delta.
    query = """
        SELECT host, SUM(bytes), SUM(CASE WHEN month = ? THEN bytes ELSE 0 END)
        FROM usage WHERE month BETWEEN ? AND ? AND host <> '*'
    """
    params = [last_month, first_month, last_month]
    if host:
        query += " AND host = ?"
        params.append(host)
    return {
        host_id: (total, this_month)
        for host_id, total, this_month in db.execute(query + " GROUP BY host", params)
    }


def report(db, host, sample):
    start = datetime.now(timezone.utc)
    first_month = start.strftime("%Y-%m")
    started = time.monotonic()
    before = read_usage(db, first_month, first_month, host)
    if sample:
        print(f"Sampling for {sample} s from {start.isoformat(timespec='seconds')} ...", flush=True)
        time.sleep(sample)
    end = datetime.now(timezone.utc) if sample else start
    month = end.strftime("%Y-%m")
    after = read_usage(db, first_month, month, host) if sample else before
    elapsed = time.monotonic() - started
    if sample and any(after.get(key, (-1, 0))[0] < value[0] for key, value in before.items()):
        raise ValueError("Counters decreased during the sample. Take a new sample.")

    print(f"UTC month {month}; metered request and response bodies combined")
    if not after:
        print("No recorded traffic in this period.")
        return
    header = f"{'HOST ID':16}  {'MONTH (B)':>16}"
    if sample:
        header += f"  {'SAMPLE (B)':>16}  {'AVG (Kbit/s)':>14}"
    print(header)
    rows = []
    for host_id, (total, this_month) in after.items():
        delta = total - before.get(host_id, (0, 0))[0]
        rows.append((delta, this_month, host_id))
    for delta, this_month, host_id in sorted(rows, key=lambda row: (-row[0], -row[1], row[2])):
        line = f"{host_id:16}  {this_month:16,d}"
        if sample:
            line += f"  {delta:16,d}  {8 * delta / elapsed / 1000:14,.3f}"
        print(line)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", help="one 16-character Relay ID (default: all IDs with traffic)")
    parser.add_argument("--sample", type=int, metavar="SECONDS",
                        help="also measure the next interval; counters flush every 30 s, so use 60 s or longer")
    args = parser.parse_args()
    if args.host is not None and not re.fullmatch(r"[a-z2-7]{16}", args.host):
        parser.error("--host expects the 16-character ID from Desktop")
    if args.sample is not None and args.sample <= 0:
        parser.error("--sample must be a positive number of seconds")

    uri = Path("/opt/dudu-relay/data/relay.db").as_uri() + "?mode=ro"
    try:
        with closing(sqlite3.connect(uri, uri=True, isolation_level=None)) as db:
            report(db, args.host, args.sample)
    except (sqlite3.Error, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
