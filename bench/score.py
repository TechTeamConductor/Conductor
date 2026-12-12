#!/usr/bin/env python3
"""Word-level accuracy of mkfastpdf output vs a reference text file.
Both sides: NFKC, split on whitespace, multiset compare. Usage: score.py ours.txt ref.txt"""
import collections
import sys
import unicodedata


def words(p):
    t = unicodedata.normalize("NFKC", open(p, encoding="utf-8", errors="replace").read())
    return collections.Counter(t.split())
a, b = words(sys.argv[1]), words(sys.argv[2])
inter = sum((a & b).values()); na, nb = sum(a.values()), sum(b.values())
r = inter / nb if nb else 1.0; p = inter / na if na else 1.0
print(f"words ours={na} ref={nb} match={inter} recall={r*100:.2f}% precision={p*100:.2f}%")
if len(sys.argv) > 3:
    print("missing:", (b - a).most_common(15)); print("extra:", (a - b).most_common(15))
