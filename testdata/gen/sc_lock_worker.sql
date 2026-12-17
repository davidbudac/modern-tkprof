-- Lock episodes, a worker: a loop of independent work (a lookup, an update of its own row of MTK_HOT, a commit that
-- waits for the redo, a think time with the worker's own period) that updates the shared row instead in about a
-- third of its turns, so it waits whenever the holder (sc_lock_holder.sql) keeps that row.
-- Usage: @sc_lock_worker.sql <worker: 1-10> <start: epoch seconds> <mode: hot|ctl> <schedule: small|big>
--   (ctl: a second row of its own; small: the shared row in 35 % of the turns until start + 33 s, names lk_* / lkc_*;
--   big: in 50 % until start + 69 s, names lb_* / lbc_*)
define W=&1
define START=&2
define MODE=&3
define SCHED=&4
column nm new_value NAME noprint
select decode('&SCHED', 'big', 'lb', 'lk') || decode('&MODE', 'ctl', 'c', '') || '_w&W' nm from dual;
@@_prologue.sql &NAME
alter session set events '10046 trace name context forever, level 8';
exec dbms_application_info.set_action('work')
declare
  t0        constant number := &START;
  w         constant number := &W;
  shared_id constant number := case '&MODE' when 'ctl' then 200 + w else 1 end;
  p_shared  constant number := case '&SCHED' when 'big' then 0.50 else 0.35 end;
  t_end     constant number := case '&SCHED' when 'big' then 69 else 33 end;
  v_name    mtk_cust.name%type;
  i         number := 0;
  function now_s return number is
    d interval day(9) to second(6) := sys_extract_utc(systimestamp) - timestamp '1970-01-01 00:00:00';
  begin
    return extract(day from d) * 86400 + extract(hour from d) * 3600 + extract(minute from d) * 60 + extract(second from d);
  end;
begin
  dbms_random.seed(7919 * w);
  if now_s < t0 + 4 + 0.15 * w then
    dbms_session.sleep(t0 + 4 + 0.15 * w - now_s); -- staggered, so the loops do not start (and parse) at once
  end if;
  while now_s < t0 + t_end loop
    i := i + 1;
    select /* mtk_lock_lookup */ name into v_name from mtk_cust where id = mod(i * 37 + w * 1000, 20000) + 1;
    if dbms_random.value < p_shared then
      update /* mtk_lock_shared */ mtk_hot set n = n + 1 where id = shared_id;
    else
      update /* mtk_lock_own */ mtk_hot set n = n + 1 where id = 100 + w;
    end if;
    commit write immediate wait;
    dbms_session.sleep(0.1 + 0.02 * w + dbms_random.value * 0.25);
  end loop;
end;
/
@@_epilogue.sql
