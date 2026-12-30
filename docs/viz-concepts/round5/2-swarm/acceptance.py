#!/usr/bin/env python3.12
"""Swarm acceptance numbers under the app's definition of an execution.

usage: python3.12 acceptance.py <mtkprof export dir>
  bin/mtkprof export testdata/sets/lock_episodes_big -o <dir>

Unlike extract.py (the mock-up), PARSE and CLOSE are not part of an execution.

  execution   the EXEC call and the FETCH calls sharing (file, cursor_id, exec_no);
              the file is contexts.process (a context changes inside a file).
              Groups with no EXEC (fetch only) are counted and left out.
  e, c        sums of calls.ela_us and calls.cpu_us (both include recursive calls)
  waits       waits.between_calls = 0 waits of those calls and of all their
              descendants (calls.parent_call_id), by waits.wait_class
  unaccounted e - c - waits (kept when negative)
  dominant    largest of CPU, each wait class, unaccounted when positive; ties go to
              CPU, then the classes by name; "none" when all are zero
  median      mean of the two middle values (internal/analyze median())
  p95         nearest rank (web/src/lib/data/iostats.ts quantile())
  tail share  share of total e in the slowest ceil(5 %) executions
  gap         widest interval of log10(e) between two neighbouring executions with at
              least max(5, 10 %) executions on each side ("empty"), and the same with up
              to floor(2 %) executions inside it ("sparse"), in decades
"""
import math
import sys

import numpy as np
import pandas as pd

MIN_EXECS = 20


def load(d):
    calls = pd.read_csv(f"{d}/calls.csv", low_memory=False)
    waits = pd.read_csv(f"{d}/waits.csv", low_memory=False)
    stmts = pd.read_csv(f"{d}/statements.csv")
    ctx = pd.read_csv(f"{d}/contexts.csv")
    proc = dict(zip(ctx.context_id, ctx.process.fillna(0)))
    calls["file"] = calls.context_id.map(proc).fillna(0)
    return calls, waits, stmts


def executions(calls, waits):
    parent = {int(a): int(b) for a, b in zip(calls.call_id, calls.parent_call_id) if not np.isnan(b)}
    inc = {}  # call_id -> {wait class: us}, own and descendants'
    w = waits[(waits.between_calls == 0) & waits.call_id.notna()]
    for (cid, cls), us in w.groupby(["call_id", "wait_class"]).ela_us.sum().items():
        a, seen = int(cid), set()
        while a is not None and a not in seen:
            seen.add(a)
            by = inc.setdefault(a, {})
            by[cls] = by.get(cls, 0) + int(us)
            a = parent.get(a)

    x = calls[calls.kind.isin(["EXEC", "FETCH"])]
    out, fetch_only = [], 0
    for _, g in x.groupby(["file", "cursor_id", "exec_no"], sort=False):
        n_exec = int((g.kind == "EXEC").sum())
        if n_exec == 0:
            fetch_only += 1
            continue
        assert n_exec == 1 and g.statement_id.nunique() == 1, g[["call_id", "kind", "exec_no"]]
        e, c = int(g.ela_us.sum()), int(g.cpu_us.sum())
        cls = {}
        for cid in g.call_id:
            for k, v in inc.get(int(cid), {}).items():
                cls[k] = cls.get(k, 0) + v
        un = e - c - sum(cls.values())
        parts = [("CPU", c), *sorted(cls.items())]
        if un > 0:
            parts.append(("unaccounted", un))
        name, best = max(parts, key=lambda p: p[1])  # max() keeps the first of equals
        out.append(dict(sid=int(g.statement_id.iloc[0]), sql_id=str(g.sql_id.iloc[0]), e=e, c=c,
                        waits=sum(cls.values()), un=un, dom=name if best > 0 else "none",
                        depth=int(g.depth.iloc[0])))
    return pd.DataFrame(out, columns=["sid", "sql_id", "e", "c", "waits", "un", "dom", "depth"]), fetch_only


def median(v):
    n = len(v)
    return v[n // 2] if n % 2 else (v[n // 2 - 1] + v[n // 2]) // 2


def quantile(v, q):
    return v[min(len(v) - 1, max(0, math.ceil(q * len(v)) - 1))]


def gap(v, inside):
    """widest (decades, below, above, lo, hi, n inside) with `inside` executions allowed in it"""
    n = len(v)
    side = max(5, math.ceil(0.1 * n))
    lg = np.log10(np.maximum(v, 1))
    best = (0.0, 0, 0, 0, 0, 0)
    for k in range(inside + 1):
        for i in range(side - 1, n - side - k):
            j = i + k + 1
            d = float(lg[j] - lg[i])
            if d > best[0]:
                best = (d, i + 1, n - j, int(v[i]), int(v[j]), k)
    return best


def statement_rows(ex, stmts):
    text = {int(r.statement_id): " ".join(str(r.sql_text).split()) for r in stmts.itertuples()}
    rows = []
    for sid, g in ex.groupby("sid"):
        if len(g) < MIN_EXECS:
            continue
        v = np.sort(g.e.values)
        n, total = len(v), int(v.sum())
        k = math.ceil(0.05 * n)
        rec = int((g.depth > 0).sum())
        rows.append(dict(
            sql_id=g.sql_id.iloc[0], text=text.get(sid, "")[:50],
            depth="depth 0" if rec == 0 else
                  ("recursive (depth " + ",".join(map(str, sorted(g.depth.unique()))) + ")") if rec == n else
                  f"mixed: {n - rec} depth 0, {rec} recursive",
            n=n, total=total, min=int(v[0]), med=int(median(v)), p95=int(quantile(v, 0.95)), max=int(v[-1]),
            k=k, share=float(v[-k:].sum() / total) if total else 0.0,
            lt1ms=int((v < 1000).sum()), ge100ms=int((v >= 100000).sum()),
            dom=", ".join(f"{a} {b}" for a, b in g.dom.value_counts().items()),
            neg=int((g.un < 0).sum()), empty=gap(v, 0), sparse=gap(v, int(0.02 * n)),
        ))
    return sorted(rows, key=lambda r: -r["total"])


def md(head, body):
    print("| " + " | ".join(head) + " |")
    print("|" + "---|" * len(head))
    for r in body:
        print("| " + " | ".join(str(c).replace("|", "\\|") for c in r) + " |")
    print()


def fgap(g):
    d, below, above, lo, hi, k = g
    return "none" if not d else f"{d:.2f} dec, {lo}..{hi} us, {below} below / {above} above" + (f", {k} inside" if k else "")


def main(d):
    calls, waits, stmts = load(d)
    ex, fetch_only = executions(calls, waits)
    rows = statement_rows(ex, stmts)
    per = ex.groupby("sid").size()
    print(f"executions {len(ex)}; statements with executions {len(per)}; statements with >= {MIN_EXECS}: {len(rows)}; "
          f"most executions of one statement {int(per.max()) if len(per) else 0}; fetch-only groups {fetch_only}; "
          f"negative unaccounted {int((ex.un < 0).sum())} (most negative {int(ex.un.min()) if len(ex) else 0} us); "
          f"orphan EXEC/FETCH rows {int(calls[calls.kind.isin(['EXEC', 'FETCH'])].orphan.sum())}\n")
    print("Times in us.\n")
    md(["sql_id", "SQL (first 50)", "depth", "execs", "total e", "min", "median", "p95", "max", "slowest 5 %: n, share",
        "e < 1 ms", "e >= 100 ms", "dominant component", "neg. unacc."],
       [[r["sql_id"], f"`{r['text']}`", r["depth"], r["n"], r["total"], r["min"], r["med"], r["p95"], r["max"],
         f"{r['k']}, {r['share']:.1%}", r["lt1ms"], r["ge100ms"], r["dom"], r["neg"]] for r in rows])
    md(["sql_id", "empty gap", "sparse gap (<= 2 % inside)"],
       [[r["sql_id"], fgap(r["empty"]), fgap(r["sparse"])] for r in rows])


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__.split("\n\n")[1])
    main(sys.argv[1])
