#!/usr/bin/env python3
"""Speed gate: compare executed instruction counts of two builds on one file, under Valgrind.

Instruction counts are stable on shared CI machines where wall-clock time is not.
    icount.py --base OLD_BIN --head NEW_BIN --file X.pdf --max-increase 3
Exit status 1 when the new build executes more than --max-increase percent extra instructions.
"""
import argparse
import re
import subprocess
import sys
import tempfile


def count(binary, pdf):
    with tempfile.TemporaryDirectory() as tmp:
        out = subprocess.run(
            ["valgrind", "--tool=callgrind", f"--callgrind-out-file={tmp}/cg.out", binary, pdf, "-o", f"{tmp}/out.txt"],
            capture_output=True, text=True, check=True,
        )
    m = re.search(r"Collected\s*:\s*(\d+)", out.stderr)
    if not m:
        sys.exit("could not read the instruction count from valgrind output")
    return int(m.group(1))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", required=True)
    ap.add_argument("--head", required=True)
    ap.add_argument("--file", required=True)
    ap.add_argument("--max-increase", type=float, default=3.0)
    a = ap.parse_args()
    base, head = count(a.base, a.file), count(a.head, a.file)
    change = (head - base) * 100.0 / base
    line = f"instructions: base {base:,}  head {head:,}  change {change:+.2f}% (limit +{a.max_increase}%)"
    print(line)
    if change > a.max_increase:
        sys.exit("speed gate failed: " + line)


if __name__ == "__main__":
    main()
