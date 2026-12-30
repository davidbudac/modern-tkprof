#!/usr/bin/env python3.12
"""Client gaps of one or two mtkprof exports -> data.json next to this file.

Rebuild (from the repo root):
  bin/mtkprof export testdata/traces/19c/io_waits.trc -o <dir>/io_waits
  bin/mtkprof export testdata/traces/19c/think_time.trc -o <dir>/think_time
  python3.12 extract.py <dir>/io_waits <dir>/think_time && python3.12 build.py

A client gap is a 'SQL*Net message from client' wait with between_calls=1. The call
before it is the last depth-0 call by trace line, the call after it the next one.
(The wait's own call_id is not used: it follows the wait's cursor, which need not be
the next call in the file.)
"""
import json
import re
import sys
from pathlib import Path

import numpy as np
import pandas as pd

PER_DECADE = 10


def load(d):
    d = Path(d)
    w = pd.read_csv(d / "waits.csv", usecols=["line", "event", "ela_us", "between_calls"])
    c = pd.read_csv(d / "calls.csv", usecols=["line", "kind", "statement_id", "depth", "ela_us", "rows"])
    s = pd.read_csv(d / "statements.csv", usecols=["statement_id", "sql_id", "sql_text"])
    g = w[(w.event == "SQL*Net message from client") & (w.between_calls == 1)].sort_values("line")
    top = c[c.depth == 0].sort_values("line").reset_index(drop=True)
    i = np.searchsorted(top.line.values, g.line.values) - 1  # -1: nothing before (trace start)
    prev = top.iloc[np.clip(i, 0, None)]
    nxt = top.iloc[np.clip(i + 1, 0, len(top) - 1)]
    gaps = pd.DataFrame({
        "us": g.ela_us.values,
        "st": np.where(i >= 0, prev.statement_id.values, -1),
        "pk": np.where(i >= 0, prev.kind.values, "start"),
        "nk": nxt.kind.values,
        "rows": np.where(i >= 0, prev.rows.values, 0),
    })
    gaps["bin"] = np.floor(np.log10(gaps.us.clip(lower=1)) * PER_DECADE).astype(int)
    return gaps, top, s


def modes(gaps):
    """Split the log histogram at valleys: the 1-2-1 smoothed count between two
    peaks falls below half of the lower peak. Returns lists of gap indexes."""
    lo, hi = gaps.bin.min() - 2, gaps.bin.max() + 2
    h = np.bincount(gaps.bin - lo, minlength=hi - lo + 1).astype(float)
    sm = np.convolve(h, [0.25, 0.5, 0.25], mode="same")
    peaks = [k for k in range(1, len(sm) - 1) if sm[k] > 0 and sm[k] >= sm[k - 1] and sm[k] > sm[k + 1]]
    kept, cuts = [peaks[0]], []
    for p in peaks[1:]:
        a = kept[-1]
        v = a + int(np.argmin(sm[a : p + 1]))
        if sm[v] < 0.5 * min(sm[a], sm[p]):
            kept.append(p)
            cuts.append(v + lo)
        elif sm[p] > sm[a]:
            kept[-1] = p
    edges = [-10**9, *cuts, 10**9]
    return [gaps[(gaps.bin >= edges[k]) & (gaps.bin < edges[k + 1])] for k in range(len(edges) - 1)]


def share(series):
    v = series.value_counts()
    return {"key": v.index[0].item() if hasattr(v.index[0], "item") else v.index[0], "share": float(v.iloc[0] / len(series))}


def pair(m):
    """Commonest (statement, call kind) before a gap of this mode, and its share."""
    v = m[["st", "pk"]].value_counts()
    return {"st": int(v.index[0][0]), "pk": v.index[0][1], "share": float(v.iloc[0] / len(m))}


def fixture(d):
    gaps, top, s = load(d)
    own = top.groupby("statement_id").ela_us.sum()
    text = s.set_index("statement_id")
    info = {}
    for st in sorted(set(gaps.st)):
        if st < 0:
            continue
        r = text.loc[st]
        info[int(st)] = {
            "sql_id": str(r.sql_id),
            "text": re.sub(r"\s+", " ", re.sub(r"/\*.*?\*/", " ", str(r.sql_text))).strip(),
            "own_us": int(own.get(st, 0)),
        }
    out_modes = [{
        "n": len(m), "us": int(m.us.sum()), "min": int(m.us.min()), "max": int(m.us.max()),
        "median": float(m.us.median()), "bin_lo": int(m.bin.min()), "bin_hi": int(m.bin.max()),
        "st": share(m.st), "pk": share(m.pk), "nk": share(m.nk), "rows": float(m.rows.median()),
        "pair": pair(m),
    } for m in modes(gaps)]
    rows = []
    for st, x in gaps[gaps.st >= 0].groupby("st"):
        rows.append({"st": int(st), "n": len(x), "median": float(x.us.median()), "us": int(x.us.sum()),
                     "rows": float(x.rows.median()), "own_us": info[int(st)]["own_us"]})
    rows.sort(key=lambda r: -r["us"])
    return {
        "name": Path(d).name,
        "per_decade": PER_DECADE,
        "gaps": [{"us": int(r.us), "st": int(r.st), "bin": int(r.bin)} for r in gaps.itertuples()],
        "statements": info,
        "modes": out_modes,
        "by_statement": rows,
        "total_us": int(gaps.us.sum()),
        "calls_us": int(top.ela_us.sum()),
    }


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("usage: extract.py <spectrum export dir> <human-session export dir>")
    data = {"main": fixture(sys.argv[1]), "human": fixture(sys.argv[2])}
    (Path(__file__).parent / "data.json").write_text(json.dumps(data, separators=(",", ":")))
    for k, f in data.items():
        print(k, f["name"], len(f["gaps"]), "gaps", f["total_us"] / 1e6, "s; calls", f["calls_us"] / 1e6)
        for m in f["modes"]:
            print("  ", m)
