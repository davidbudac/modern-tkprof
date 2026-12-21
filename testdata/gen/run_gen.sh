#!/usr/bin/env bash
# Generates the 10046 trace fixtures for modern-tkprof inside the dbmint VM (oracle OS user).
#
#   ./run_gen.sh                 -> setup user, schema, every scenario, reference CSVs, big loop
#   ./run_gen.sh errors lobs     -> only those scenarios (schema setup still runs; it is idempotent)
#   ./run_gen.sh workload        -> four concurrent sessions into out/workload/ (a directory test set)
#   ./run_gen.sh big             -> only the big loop  (BIG_ITER=120000 by default, ~990 bytes of trace per iteration)
#   ./run_gen.sh opt             -> the 10053 (optimizer trace) scenarios: ten 10053-only traces (out/opt_*.trc, no
#                                   tkprof) and opt_interleaved (10046 + 10053, with tkprof); also in the default run.
#                                   Any of them by name too: ./run_gen.sh opt_two opt_part
#   ./run_gen.sh diag            -> the diagnostic-dump scenarios (diag_*: heap dumps, PGA and SGA memory summaries, error stack, process state, a dump inside
#                                   a 10046 trace, deadlock, hang analysis, system state, an out-of-memory error in a local SYSDBA session under a memory limit) into out/diag_*.trc.
#                                   NOT in the default run: diag_oom writes an incident to the ADR and a line to the alert log,
#                                   diag_hang / diag_sysstate use SYSDBA and wait on row locks for about 20 s. By name too:
#                                   ./run_gen.sh diag_errorstack diag_heap_pga. diag_heap_shared (the shared pool, about 31 MB) is
#                                   not in the group; it writes out/big/diag_heap_shared.trc.
#   ./run_gen.sh px_trace        -> the parallel execution trace scenarios ("_px_trace", px_trace_*): a join, a partial and a
#                                   serial downgrade, a refusal (ORA-12827), a queued statement, a degree limit, two parallel
#                                   trees, and 10046 + PX trace in one file; the coordinator's file is out/px_trace_X.trc, the
#                                   slaves' out/px_trace_X_p00n.trc; px_trace_repeat runs one statement four times. Four of them hold up to all of the instance's PX servers
#                                   for some seconds (_px_holder.sql). Not in the default run. By name too.
#   ./run_gen.sh demo_pool       -> the demo's many small files: DEMO_SESSIONS (300) short web requests, DEMO_PARALLEL (10) at
#                                   a time, one session and one trace each, into out/demo/pool/; trcsess merges them by client
#                                   id into out/demo/pool_merged.trc (+ tkprof). Not in the default run.
#   ./run_gen.sh lock_episodes   -> a holder and six workers with ten planted row-lock episodes into out/lock_episodes/, then
#                                   the same with no shared row into out/lock_episodes_ctl/ (about 35 s each). Not in the default run.
#   ./run_gen.sh lock_episodes_big -> a holder and ten workers with twenty-four planted episodes into out/lock_episodes_big/,
#                                   then the control into out/lock_episodes_big_ctl/ (about 70 s each). Not in the default run.
#   ./run_gen.sh demo_batch      -> the demo's huge file: one nightly-batch session, DEMO_ITER iterations (default 4,600,000,
#                                   about 2.4 GB of trace) into out/demo/batch.trc (+ tkprof, timed). Not in the default run.
#
# Env: MTK_PASSWORD (default mtk), MTK_SERVICE (default //localhost:1521/pdb1.world),
#      ORACLE_SID (default cdb1), BIG_ITER (default 120000), OUT (default ./out),
#      DEMO_SESSIONS (300), DEMO_PARALLEL (10), DEMO_ITER (4600000)
# Safety: session-level parameters only; never drops/truncates/removes; only touches schema MTK. (The diag_* scenarios also run
# a SYSDBA session for dumps, and diag_oom runs a local SYSDBA session into a memory limit: one incident in the ADR.)
set -u
cd "$(dirname "$0")" || exit 1
export ORACLE_SID=${ORACLE_SID:-cdb1}
export ORAENV_ASK=NO
. oraenv >/dev/null 2>&1
export NLS_LANG=AMERICAN_AMERICA.AL32UTF8
MTK_PASSWORD=${MTK_PASSWORD:-mtk}
MTK_SERVICE=${MTK_SERVICE:-//localhost:1521/pdb1.world}
BIG_ITER=${BIG_ITER:-120000}
OUT=${OUT:-$PWD/out}
CONN="mtk/${MTK_PASSWORD}@${MTK_SERVICE}"
mkdir -p "$OUT/log" "$OUT/ref"

ALL_SCENARIOS="basic_binds plsql_recursive errors io_waits lobs plan_stat_all level_4 level_8 level_1 truncated cursor_cache nasty_sql multisession parallel midtrace_start plan_change exec_loom stats_basic px_io think_time opt"
# 10053-only scenarios: the file is an optimizer trace without 10046 records, so tkprof is not run on it
OPT_SCENARIOS="opt_subq_binds opt_two opt_join8 opt_nostats_ds opt_part opt_parallel opt_dml opt_setop opt_altered opt_unified"
# diagnostic dumps (see the header); heap_large, hang, sysstate and ora4030 have special handling below
DIAG_SCENARIOS="diag_heap_pga diag_heap_uga diag_heap_sub diag_heap_contents diag_heap_large diag_heap_large_pdb diag_errorstack diag_errorstack_l2 diag_errorstack_l1 diag_procstate diag_in_10046 diag_in_10046_l3 diag_deadlock diag_hang diag_sysstate diag_pga_summary diag_pga_detail diag_sga_summary diag_oom"
# parallel execution traces (see the header)
PX_SCENARIOS="px_trace_join px_trace_downgrade px_trace_serial px_trace_refused px_trace_queue px_trace_limit px_trace_trees px_trace_repeat px_trace_10046"
if [ $# -eq 0 ]; then
  TARGETS="$ALL_SCENARIOS ref big"
else
  TARGETS="$*"
fi

# the group word "opt" stands for all the 10053 scenarios (opt_interleaved, the only one with 10046 records, goes through tkprof)
TARGETS=$(printf '%s\n' $TARGETS | sed "s/^opt\$/$OPT_SCENARIOS opt_interleaved/; s/^diag\$/$DIAG_SCENARIOS/; s/^px_trace\$/$PX_SCENARIOS/" | tr '\n' ' ')

log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }

TRACE_DIR=$(sqlplus -S -L / as sysdba <<'SQL' | tr -d '[:space:]'
set heading off feedback off pagesize 0
select value from v$diag_info where name = 'Diag Trace';
exit
SQL
)
log "trace dir: $TRACE_DIR"

log "setup user MTK"
sqlplus -S -L / as sysdba @00_setup_user.sql "$MTK_PASSWORD" > "$OUT/log/00_setup_user.log" 2>&1 || log "WARN: setup user rc=$?"
grep -E '^ORA-|^SP2-' "$OUT/log/00_setup_user.log" | grep -v 'ORA-01920' && log "WARN: errors in setup user log"
log "schema MTK"
sqlplus -S -L "$CONN" @01_schema.sql > "$OUT/log/01_schema.log" 2>&1 || log "WARN: schema rc=$?"
grep -E '^ORA-|^SP2-' "$OUT/log/01_schema.log" && log "WARN: errors in schema log"

# run_scenario <name> [sqlplus args...] : runs sc_<name>.sql as MTK, then copies the trace
run_scenario() {
  local scn=$1; shift
  : > "$OUT/$scn.tracefile"      # truncate stale marker (no rm anywhere in this script)
  sqlplus -S -L "$CONN" "@sc_$scn.sql" "$@" > "$OUT/log/$scn.log" 2>&1
  collect "$scn"
}
# run_scenario_sys <name> [sqlplus args...] : the same as SYSDBA in CDB$ROOT (dumps that need it)
run_scenario_sys() {
  local scn=$1; shift
  : > "$OUT/$scn.tracefile"
  sqlplus -S -L / as sysdba "@sc_$scn.sql" "$@" > "$OUT/log/$scn.log" 2>&1
  collect "$scn"
}
# collect <name> [destination directory] : copies the trace file named in out/<name>.tracefile to <dir>/<name>.trc
collect() {
  local scn=$1
  local dest=${2:-$OUT}
  local tf
  tf=$(tr -d '[:space:]' < "$OUT/$scn.tracefile" 2>/dev/null)
  if [ -z "$tf" ] || [ ! -f "$tf" ]; then
    log "ERROR: no trace file recorded for $scn (see $OUT/log/$scn.log)"; return 1
  fi
  cp -p "$tf" "$dest/$scn.trc"
  log "$scn -> $(basename "$tf") ($(stat -c %s "$dest/$scn.trc") bytes, $(wc -l < "$dest/$scn.trc") lines)"
}
tkprof_both() {
  local scn=$1
  tkprof "$OUT/$scn.trc" "$OUT/$scn.tkprof.txt" sys=yes waits=yes aggregate=yes sort=prsela,exeela,fchela > /dev/null 2>&1 || log "WARN: tkprof $scn rc=$?"
  tkprof "$OUT/$scn.trc" "$OUT/$scn.tkprof-noagg.txt" sys=yes waits=yes aggregate=no sort=prsela,exeela,fchela > /dev/null 2>&1 || log "WARN: tkprof noagg $scn rc=$?"
}

# px_hold <n> <seconds> : starts sessions that hold PX servers (32 with n=1, all 40 with n=2) and waits until they do
px_hold() {
  local want=32 i
  sqlplus -S -L "$CONN" @_px_holder.sql 16 "$2" > "$OUT/log/px_holder_1.log" 2>&1 &
  if [ "$1" -gt 1 ]; then
    px_in_use 32
    sqlplus -S -L "$CONN" @_px_holder.sql 16 "$2" > "$OUT/log/px_holder_2.log" 2>&1 &
    want=40
  fi
  px_in_use "$want"
}
px_in_use() {
  local n=0 i
  for i in $(seq 1 20); do
    n=$(printf "set heading off feedback off pagesize 0\nselect count(*) from v\$px_process where status = 'IN USE';\nexit\n" | sqlplus -S -L / as sysdba | tr -d '[:space:]')
    [ "${n:-0}" -ge "$1" ] && break
    sleep 0.3
  done
  log "PX servers in use: $n (wanted $1)"
}

for t in $TARGETS; do
  case "$t" in
    px_trace_*)
      log "scenario $t"
      touch "$OUT/.px_trace_marker"; sleep 1
      case "$t" in
        px_trace_downgrade|px_trace_refused|px_trace_queue) px_hold 1 6 ;;
        px_trace_serial) px_hold 2 6 ;;
      esac
      run_scenario "$t"
      wait
      for slave in $(find "$TRACE_DIR" -maxdepth 1 -name "${ORACLE_SID}_p0*_mtk_$t.trc" -newer "$OUT/.px_trace_marker" | sort); do
        p=$(basename "$slave" | sed "s/^${ORACLE_SID}_\(p[0-9a-z]*\)_.*/\1/")
        cp -p "$slave" "$OUT/${t}_$p.trc"
      done
      log "$t: $(ls "$OUT" | grep -c "^${t}_p0") slave files"
      if [ "$t" = px_trace_10046 ]; then tkprof_both "$t"; fi
      ;;
    multisession)
      log "scenario multisession (two concurrent sessions)"
      : > "$OUT/multisession_a.tracefile"; : > "$OUT/multisession_b.tracefile"
      sqlplus -S -L "$CONN" @sc_multisession_a.sql > "$OUT/log/multisession_a.log" 2>&1 &
      sqlplus -S -L "$CONN" @sc_multisession_b.sql > "$OUT/log/multisession_b.log" 2>&1 &
      wait
      collect multisession_a; collect multisession_b
      trcsess output="$OUT/multisession.trc" service=pdb1 "$OUT/multisession_a.trc" "$OUT/multisession_b.trc" > "$OUT/log/trcsess.log" 2>&1 || log "WARN: trcsess rc=$?"
      log "multisession.trc merged ($(wc -l < "$OUT/multisession.trc") lines)"
      tkprof_both multisession; tkprof_both multisession_a; tkprof_both multisession_b
      ;;
    parallel)
      log "scenario parallel"
      touch "$OUT/.px_marker"; sleep 1
      run_scenario parallel
      slave=$(find "$TRACE_DIR" -maxdepth 1 -name "${ORACLE_SID}_p0*.trc" -newer "$OUT/.px_marker" | sort | head -1)
      if [ -n "$slave" ]; then
        cp -p "$slave" "$OUT/parallel_slave.trc"
        log "parallel slave trace: $(basename "$slave")"
        tkprof_both parallel_slave
      else
        log "WARN: no PX slave trace found"
      fi
      tkprof_both parallel
      ;;
    px_io)
      # every slave trace of this run (one file per slave process: px_io_slave_p000.trc ...)
      log "scenario px_io"
      touch "$OUT/.px_io_marker"; sleep 1
      run_scenario px_io
      found=0
      for slave in $(find "$TRACE_DIR" -maxdepth 1 -name "${ORACLE_SID}_p0*_mtk_px_io.trc" -newer "$OUT/.px_io_marker" | sort); do
        p=$(basename "$slave" | cut -d_ -f2)
        cp -p "$slave" "$OUT/px_io_slave_$p.trc"
        log "px_io slave trace: $(basename "$slave") -> px_io_slave_$p.trc ($(stat -c %s "$slave") bytes)"
        tkprof_both "px_io_slave_$p"; found=1
      done
      [ $found = 1 ] || log "WARN: no PX slave trace found"
      tkprof_both px_io
      ;;
    opt_parallel)
      # 10053 only, no tkprof. The query coordinator's trace is the fixture; PX slave trace files of the run
      # (if any) are copied to out/opt_parallel_slave_pNNN.trc for inspection, not meant for testdata
      log "scenario opt_parallel"
      touch "$OUT/.opt_px_marker"; sleep 1
      run_scenario opt_parallel
      for slave in $(find "$TRACE_DIR" -maxdepth 1 -name "${ORACLE_SID}_p0*.trc" -newer "$OUT/.opt_px_marker" | sort); do
        p=$(basename "$slave" | cut -d_ -f2)
        cp -p "$slave" "$OUT/opt_parallel_slave_$p.trc"
        log "opt_parallel slave trace: $(basename "$slave") ($(stat -c %s "$slave") bytes, $(grep -c 'Registered qb' "$slave") optimizer dumps)"
      done
      ;;
    opt_subq_binds|opt_two|opt_join8|opt_nostats_ds|opt_part|opt_dml|opt_setop|opt_altered|opt_unified)
      log "scenario $t (10053 only)"
      run_scenario "$t"
      ;;
    diag_heap_pga|diag_heap_uga|diag_heap_sub|diag_heap_contents|diag_heap_large_pdb|diag_errorstack|diag_errorstack_l2|diag_errorstack_l1|diag_procstate|diag_pga_summary)
      log "scenario $t (dump, no tkprof)"
      run_scenario "$t"
      ;;
    diag_heap_large|diag_sga_summary)
      log "scenario $t (SYSDBA, no tkprof)"
      run_scenario_sys "$t"
      ;;
    diag_heap_shared)
      # about 31 MB: not a fixture, kept in out/big/
      log "scenario $t (SYSDBA, shared pool, to out/big/)"
      mkdir -p "$OUT/big"
      : > "$OUT/$t.tracefile"
      sqlplus -S -L / as sysdba "@sc_$t.sql" > "$OUT/log/$t.log" 2>&1
      collect "$t" "$OUT/big"
      ;;
    diag_deadlock)
      # two sessions deadlock on two rows (ORA-00060 in one of them); the deadlock graph is in the trace of the one
      # that detected it: that file is copied to out/diag_deadlock.trc, both to out/diag_deadlock_a.trc / _b.trc
      log "scenario diag_deadlock (two concurrent sessions)"
      : > "$OUT/diag_deadlock_a.tracefile"; : > "$OUT/diag_deadlock_b.tracefile"
      sqlplus -S -L "$CONN" @_diag_deadlock_a.sql > "$OUT/log/diag_deadlock_a.log" 2>&1 &
      sqlplus -S -L "$CONN" @_diag_deadlock_b.sql > "$OUT/log/diag_deadlock_b.log" 2>&1 &
      wait
      for x in a b; do
        # only the session that detected the deadlock writes a trace file; the other one may have none
        tf=$(tr -d '[:space:]' < "$OUT/diag_deadlock_$x.tracefile" 2>/dev/null)
        if [ -n "$tf" ] && [ -f "$tf" ]; then collect "diag_deadlock_$x"; else log "diag_deadlock: session $x wrote no trace file"; fi
        if grep -q 'DEADLOCK DETECTED' "$OUT/diag_deadlock_$x.trc" 2>/dev/null; then
          cp -p "$OUT/diag_deadlock_$x.trc" "$OUT/diag_deadlock.trc"
          log "diag_deadlock: the deadlock graph is in session $x's trace -> diag_deadlock.trc ($(stat -c %s "$OUT/diag_deadlock.trc") bytes)"
        fi
      done
      [ -f "$OUT/diag_deadlock.trc" ] || log "WARN: no DEADLOCK DETECTED in either trace"
      ;;
    diag_hang|diag_hang_event|diag_sysstate)
      # three MTK sessions wait in a chain on row locks (_diag_chain_1/2/3.sql); the SYSDBA session sc_<t>.sql takes the
      # dump while they wait; the dumping session's own trace goes to out/<t>.trc (the system state levels to out/diag_sysstate_l<n>.trc)
      log "scenario $t (lock chain of three sessions + a SYSDBA dumper)"
      touch "$OUT/.diag_marker"; sleep 1
      hold=16; [ "$t" = diag_sysstate ] && hold=30
      sqlplus -S -L "$CONN" @_diag_chain_1.sql $hold > "$OUT/log/${t}_chain1.log" 2>&1 &
      sqlplus -S -L "$CONN" @_diag_chain_2.sql > "$OUT/log/${t}_chain2.log" 2>&1 &
      sqlplus -S -L "$CONN" @_diag_chain_3.sql > "$OUT/log/${t}_chain3.log" 2>&1 &
      : > "$OUT/$t.tracefile"
      if [ "$t" = diag_sysstate ]; then for lvl in 1 2 258 266; do : > "$OUT/diag_sysstate_l$lvl.tracefile"; done; fi
      sqlplus -S -L / as sysdba "@sc_$t.sql" > "$OUT/log/$t.log" 2>&1
      wait
      collect "$t"
      if [ "$t" = diag_sysstate ]; then
        for lvl in 1 2 258 266; do collect "diag_sysstate_l$lvl"; done
      else
        # the hang analysis is written by the dumping session itself; say so if another process (DIA0) wrote one too
        mine=$(tr -d '[:space:]' < "$OUT/$t.tracefile")
        for f in $(find "$TRACE_DIR" -maxdepth 1 -name "*.trc" -newer "$OUT/.diag_marker" | sort); do
          [ "$f" = "$mine" ] && continue
          if grep -q '^HANG ANALYSIS' "$f"; then cp -p "$f" "$OUT/${t}_$(basename "$f")"; log "$t: another trace file holds a hang analysis: $(basename "$f")"; fi
        done
      fi
      ;;
    diag_pga_detail)
      # SYSDBA asks another process (an MTK session that holds about 7 MB) for its PGA memory detail
      log "scenario $t (one MTK session holding memory + a SYSDBA dumper)"
      sqlplus -S -L "$CONN" @_diag_pgadetail_s1.sql > "$OUT/log/${t}_target.log" 2>&1 &
      : > "$OUT/$t.tracefile"
      sqlplus -S -L / as sysdba "@sc_$t.sql" > "$OUT/log/$t.log" 2>&1
      wait
      collect "$t"
      ;;
    diag_oom)
      # a local bequeath SYSDBA session under 'ulimit -d' grows a PL/SQL collection until the process gets no memory (see the
      # header of sc_diag_oom.sql: on the lab this gives ORA-27102 / an ORA-06544 incident, not ORA-04030). Writes one incident
      # to the ADR. The incident trace files written during the run are copied to out/diag_oom_incident*.trc
      log "scenario $t (SYSDBA under ulimit -d ${OOM_LIMIT_KB:-300000})"
      touch "$OUT/.diag_oom_marker"; sleep 1
      : > "$OUT/$t.tracefile"
      ( ulimit -d "${OOM_LIMIT_KB:-300000}"; timeout 300 sqlplus -S -L / as sysdba "@sc_$t.sql" > "$OUT/log/$t.log" 2>&1 )
      collect "$t"
      n=0
      for f in $(find "$TRACE_DIR/../incident" -name "*_i*.trc" -newer "$OUT/.diag_oom_marker" | sort); do
        n=$((n + 1)); dst="$OUT/diag_oom_incident.trc"; [ $n -gt 1 ] && dst="$OUT/diag_oom_incident$n.trc"
        cp -p "$f" "$dst"
        log "$t: incident trace $f -> $(basename "$dst") ($(stat -c %s "$f") bytes, $(wc -l < "$f") lines)"
      done
      [ $n -gt 0 ] || log "WARN: no incident trace file written"
      ;;
    midtrace_start)
      log "scenario midtrace_start (two files: part1 + continuation)"
      : > "$OUT/midtrace_start_part1.tracefile"
      run_scenario midtrace_start && tkprof_both midtrace_start
      collect midtrace_start_part1 && tkprof_both midtrace_start_part1
      ;;
    workload)
      # A directory of traces from one run: four concurrent sessions (orders, report with PX slaves,
      # batch whose trace continues in a second file, admin), kept under their original ADR names.
      log "scenario workload (four concurrent sessions -> $OUT/workload/)"
      mkdir -p "$OUT/workload"; touch "$OUT/.wl_marker"; sleep 1
      for s in wl_orders wl_report wl_batch wl_admin; do
        : > "$OUT/$s.tracefile"
        sqlplus -S -L "$CONN" "@sc_$s.sql" > "$OUT/log/$s.log" 2>&1 &
      done
      wait
      find "$TRACE_DIR" -maxdepth 1 -name "*.trc" -newer "$OUT/.wl_marker" \
        \( -name "*_mtk_wl_*" -o -name "${ORACLE_SID}_p0*" \) | sort | while read -r tf; do
        cp -p "$tf" "$OUT/workload/"
        log "workload: $(basename "$tf") ($(stat -c %s "$tf") bytes)"
      done
      ;;
    big)
      log "big loop ($BIG_ITER iterations)"
      run_scenario big_loop "$BIG_ITER"
      ;;
    demo_pool)
      # Many small files: one short session per web request (browse 60 %, order 30 %, report 10 %), kept under their
      # ADR names; the orders queue on one shared row, a wait no single file shows the extent of.
      n=${DEMO_SESSIONS:-300}; p=${DEMO_PARALLEL:-10}
      log "scenario demo_pool ($n sessions, $p at a time -> $OUT/demo/pool/)"
      mkdir -p "$OUT/demo/pool" "$OUT/log/demo_pool"; touch "$OUT/.demo_pool_marker"; sleep 1
      seq 1 "$n" | xargs -P "$p" -I{} sh -c 'r=$1; case $((r % 10)) in 6|7|8) k=order;; 9) k=report;; *) k=browse;; esac
        sqlplus -S -L "$2" @sc_demo_pool.sql "$k" "$r" > "$3/log/demo_pool/$r.log" 2>&1' _ {} "$CONN" "$OUT"
      find "$TRACE_DIR" -maxdepth 1 -name "*_mtk_demo_pool.trc" -newer "$OUT/.demo_pool_marker" -exec cp -p {} "$OUT/demo/pool/" \;
      log "demo_pool: $(ls "$OUT/demo/pool" | wc -l) files, $(du -sh "$OUT/demo/pool" | cut -f1)"
      trcsess output="$OUT/demo/pool_merged.trc" clientid=mtk_client_demo_pool "$OUT"/demo/pool/*.trc > "$OUT/log/demo_trcsess.log" 2>&1 || log "WARN: trcsess rc=$?"
      log "demo_pool merged: $(stat -c %s "$OUT/demo/pool_merged.trc") bytes"
      tkprof "$OUT/demo/pool_merged.trc" "$OUT/demo/pool_merged.tkprof.txt" sys=yes waits=yes sort=prsela,exeela,fchela > /dev/null 2>&1 || log "WARN: tkprof rc=$?"
      sqlplus -S -L "$CONN" > "$OUT/log/demo_pool_cleanup.log" 2>&1 <<'SQL'
delete from mtk_orders where status = 'DEMO';
commit;
exit
SQL
      ;;
    demo_batch)
      it=${DEMO_ITER:-4600000}
      log "scenario demo_batch ($it iterations)"
      mkdir -p "$OUT/demo"
      run_scenario demo_batch "$it" && mv "$OUT/demo_batch.trc" "$OUT/demo/batch.trc"
      log "demo_batch: $(stat -c %s "$OUT/demo/batch.trc") bytes"
      s=$(date +%s)
      tkprof "$OUT/demo/batch.trc" "$OUT/demo/batch.tkprof.txt" sys=yes waits=yes sort=prsela,exeela,fchela > /dev/null 2>&1 || log "WARN: tkprof rc=$?"
      log "demo_batch: tkprof took $(( $(date +%s) - s )) s"
      ;;
    lock_episodes|lock_episodes_big)
      # Planted row-lock episodes among independent work (docs/viz-concepts/session-lanes/README.md § Out-of-sample run,
      # § Second out-of-sample run): a holder (sc_lock_holder.sql) and six (small) or ten (big) workers
      # (sc_lock_worker.sql) from one start time, then the same with no shared row (the control), kept under their ADR
      # names in out/<scenario>/ and out/<scenario>_ctl/. The workers update rows of MTK_HOT only (a counter); nothing
      # is deleted.
      if [ "$t" = lock_episodes_big ]; then sched=big; nw=10; pfx=lb; else sched=small; nw=6; pfx=lk; fi
      for mode in hot ctl; do
        if [ "$mode" = hot ]; then d=$OUT/$t; tag=mtk_${pfx}_; else d=$OUT/${t}_ctl; tag=mtk_${pfx}c_; fi
        log "scenario $t ($mode -> $d/)"
        mkdir -p "$d"; touch "$OUT/.lk_marker"; sleep 1
        start=$(( $(date +%s) + 6 ))
        sqlplus -S -L "$CONN" @sc_lock_holder.sql "$start" "$mode" "$sched" > "$OUT/log/${t}_holder_$mode.log" 2>&1 &
        for w in $(seq 1 $nw); do
          sleep 0.4 # one connection at a time
          sqlplus -S -L "$CONN" @sc_lock_worker.sql "$w" "$start" "$mode" "$sched" > "$OUT/log/${t}_w${w}_$mode.log" 2>&1 &
        done
        wait
        find "$TRACE_DIR" -maxdepth 1 -name "*_${tag}*.trc" -newer "$OUT/.lk_marker" | sort | while read -r tf; do
          cp -p "$tf" "$d/"
          log "$t: $(basename "$tf") ($(stat -c %s "$tf") bytes)"
        done
      done
      ;;
    ref)
      log "reference dumps"
      sqlplus -S -L / as sysdba @ref_dump.sql > "$OUT/log/ref_dump.log" 2>&1 || log "WARN: ref dump rc=$?"
      ls -la "$OUT/ref"
      ;;
    *)
      log "scenario $t"
      run_scenario "$t" && tkprof_both "$t"
      ;;
  esac
done
log "done; outputs in $OUT"
