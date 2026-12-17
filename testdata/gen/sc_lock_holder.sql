-- Lock episodes, the holder: at planned offsets from a common start it updates the shared row of MTK_HOT and keeps
-- the transaction open for a planned time (slow work inside a transaction: a sleep), then commits. Six workers
-- (sc_lock_worker.sql) update that row now and then and wait for it. The schedule is the ground truth of
-- docs/viz-concepts/session-lanes/README.md § Out-of-sample run (small) and § Second out-of-sample run (big); change
-- it there too.
-- Usage: @sc_lock_holder.sql <start: epoch seconds> <mode: hot|ctl> <schedule: small|big>   (ctl: a row of its own,
-- so nothing waits; small: ten episodes, names lk_* / lkc_*; big: twenty-four, names lb_* / lbc_*)
define START=&1
define MODE=&2
define SCHED=&3
column nm new_value NAME noprint
select decode('&SCHED', 'big', 'lb', 'lk') || decode('&MODE', 'ctl', 'c', '') || '_holder' nm from dual;
@@_prologue.sql &NAME
alter session set events '10046 trace name context forever, level 8';
exec dbms_application_info.set_action('episodes')
declare
  t0     constant number := &START;
  row_id constant number := case '&MODE' when 'ctl' then 99 else 1 end;
  type nums is table of number;
  at_s nums := case '&SCHED' when 'big' then
    nums(8.0, 10.5, 13.0, 15.5, 18.0, 20.5, 23.0, 25.5, 28.0, 30.5, 33.0, 35.5, 38.0, 40.5, 43.0, 45.5, 48.0, 50.5, 53.0, 55.5, 58.0, 60.5, 63.0, 65.5)
    else nums(8.0, 10.5, 13.0, 15.5, 18.0, 20.5, 23.0, 25.5, 28.0, 30.5) end;
  hold nums := case '&SCHED' when 'big' then
    nums(0.06, 0.40, 0.15, 0.90, 0.25, 0.08, 0.60, 0.20, 1.20, 0.10, 0.35, 0.05, 0.75, 0.30, 0.12, 0.50, 0.18, 1.00, 0.07, 0.45, 0.22, 0.80, 0.10, 0.65)
    else nums(0.08, 0.50, 0.15, 1.00, 0.30, 0.08, 0.70, 0.20, 0.40, 0.12) end;
  function now_s return number is
    d interval day(9) to second(6) := sys_extract_utc(systimestamp) - timestamp '1970-01-01 00:00:00';
  begin
    return extract(day from d) * 86400 + extract(hour from d) * 3600 + extract(minute from d) * 60 + extract(second from d);
  end;
begin
  for i in 1 .. at_s.count loop
    if now_s < t0 + at_s(i) then
      dbms_session.sleep(t0 + at_s(i) - now_s);
    end if;
    update /* mtk_lock_hold */ mtk_hot set n = n + 1 where id = row_id;
    dbms_session.sleep(hold(i));
    commit write immediate wait;
  end loop;
end;
/
@@_epilogue.sql
