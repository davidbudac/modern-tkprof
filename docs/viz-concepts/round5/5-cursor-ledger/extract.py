#!/usr/bin/env python3.12
"""Cursor ledger: one record per cursor life, from mtkprof CSV exports.

Rebuild (from the repository root):
  for f in cursor_cache plan_change pinx_worker_w01; do bin/mtkprof export testdata/traces/19c/$f.trc -o DIR/$f; done
  bin/mtkprof export testdata/sets/workload -o DIR/workload
  python3.12 extract.py DIR/cursor_cache DIR/plan_change DIR/pinx_worker_w01 DIR/workload && python3.12 build.py

A cursor life = the calls on one cursor handle (cursor_number) from its first call
(a PARSE, or whatever comes first) to the next CLOSE. An engine cursor_id is wider:
one PARSING IN CURSOR section to the next on that handle, often many lives.
"""
import json, os, sys, datetime
import pandas as pd

WINDOW = 400          # calls shown for traces longer than 1000 calls


def life_of(rows):
    parse = next((r for r in rows if r.kind == "PARSE"), None)
    close = next((r for r in rows if r.kind == "CLOSE"), None)
    execs = [r for r in rows if r.kind == "EXEC"]
    return {
        "st": int(rows[0].statement_id), "cid": int(rows[0].cursor_id),
        "a": int(rows[0].n), "b": int(rows[-1].n),
        "parse": None if parse is None else {"x": int(parse.n), "hard": int(parse.misses > 0), "ela": int(parse.self_ela_us)},
        "execs": [{"x": int(r.n), "miss": int(r.misses > 0)} for r in execs],
        "close": None if close is None else int(close.close_type),
    }


def section(d):
    name = os.path.basename(os.path.normpath(d))
    calls = pd.read_csv(f"{d}/calls.csv")
    cursors = pd.read_csv(f"{d}/cursors.csv")
    stmts = pd.read_csv(f"{d}/statements.csv").set_index("statement_id")
    if name == "workload":   # the order-entry session only
        ctx = pd.read_csv(f"{d}/contexts.csv")
        calls = calls[calls.context_id.isin(ctx[ctx.module == "mtk_wl_orders"].context_id)]
    calls = calls.merge(cursors[["cursor_id", "cursor_number"]], on="cursor_id", how="left").sort_values("call_id")
    calls["n"] = range(len(calls))       # call order within the session

    opened, lives = {}, []
    for r in calls[calls.kind != "XCTEND"].itertuples():
        k = r.cursor_number
        cur = opened.get(k)
        if cur and (cur[0].statement_id != r.statement_id or r.kind == "PARSE"):
            lives.append(life_of(cur)); cur = None
        if not cur:
            cur = opened[k] = []
        cur.append(r)
        if r.kind == "CLOSE":
            lives.append(life_of(opened.pop(k)))
    lives += [life_of(v) for v in opened.values()]
    lives.sort(key=lambda l: l["a"])

    # summary over the whole session trace (not only the window)
    parses = calls[calls.kind == "PARSE"]
    closes = calls[calls.kind == "CLOSE"]
    summary = {
        "calls": len(calls), "lives": len(lives), "parses": len(parses),
        "execs": int((calls.kind == "EXEC").sum()),
        "hard": int((parses.misses > 0).sum()),
        "execMiss": int(((calls.kind == "EXEC") & (calls.misses > 0)).sum()),
        "execMissNoParse": sum(1 for l in lives if any(e["miss"] for e in l["execs"]) and not (l["parse"] and l["parse"]["hard"])),
        "noParse": sum(1 for l in lives if not l["parse"]),
        "closes": len(closes), "ct": {str(int(k)): int(v) for k, v in closes.close_type.value_counts().items()},
        "parseCpu": int(parses.self_cpu_us.sum()), "parseEla": int(parses.self_ela_us.sum()),
        "cpu": int(calls.self_cpu_us.sum()), "ela": int(calls.self_ela_us.sum()),
        "parseSelfEqualsCpu": bool((parses.self_cpu_us == parses.cpu_us).all()),
        "maxExecsPerLife": max(len(l["execs"]) for l in lives),
    }

    # window: cut at the last CLOSE within WINDOW calls
    shown = len(calls)
    if len(calls) > 1000:
        shown = int(calls[(calls.kind == "CLOSE") & (calls.n < WINDOW)].n.max()) + 1
    vis = [l for l in lives if l["b"] < shown]
    omitted = 0
    if name == "workload":   # compact: statements executed at least twice
        per = {}
        for l in vis:
            per[l["st"]] = per.get(l["st"], 0) + len(l["execs"])
        keep = {s for s, n in per.items() if n >= 2}
        omitted = len(per) - len(keep)
        vis = [l for l in vis if l["st"] in keep]

    lanes = []
    for sid in dict.fromkeys(l["st"] for l in vis):
        s = stmts.loc[sid]
        ls = [l for l in vis if l["st"] == sid]
        lanes.append({
            "st": sid, "sql_id": s.sql_id if isinstance(s.sql_id, str) else "(unknown)",
            "sql": " ".join(str(s.sql_text).split()),
            "p": sum(1 for l in ls if l["parse"]), "e": sum(len(l["execs"]) for l in ls),
            "h": sum(1 for l in ls if l["parse"] and l["parse"]["hard"]),
        })

    # clock at a few calls, from tim deltas (wall_us is not monotonic)
    w0, t0 = int(calls.wall_us.iloc[0]), int(calls.tim.iloc[0])
    ticks = []
    for i in range(5):
        n = round(i * (shown - 1) / 4)
        us = w0 + int(calls.tim.iloc[n]) - t0
        ticks.append({"x": n, "t": datetime.datetime.fromtimestamp(us / 1e6, datetime.timezone.utc).strftime("%H:%M:%S.%f")[:-3]})

    return {"name": name, "shown": shown, "summary": summary, "lanes": lanes, "lives": vis,
            "omitted": omitted, "ticks": ticks,
            "allParses": [{"x": int(r.n), "hard": int(r.misses > 0)} for r in parses.itertuples()] if shown < len(calls) else []}


out = [section(d) for d in sys.argv[1:]]
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "data.json"), "w") as f:
    json.dump(out, f, separators=(",", ":"))
for s in out:
    print(s["name"], "shown", s["shown"], "lanes", len(s["lanes"]), "lives", len(s["lives"]), "omitted", s["omitted"], s["summary"])
    for l in s["lanes"]:
        ls = [x for x in s["lives"] if x["st"] == l["st"]]
        print("   ", l["sql_id"], l["p"], l["e"], l["h"], "ct", "".join("-" if x["close"] is None else str(x["close"]) for x in ls)[:40],
              "parse_us", [x["parse"]["ela"] for x in ls if x["parse"]][:12])
