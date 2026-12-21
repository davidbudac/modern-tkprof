-- Holds PX servers for the px_trace_* scenarios that need a shortage: opens a parallel cursor (degree &1, two slave sets,
-- so twice as many servers) and keeps it open for &2 seconds.
define DEG=&1
define SECS=&2
set verify off feedback off
exec dbms_application_info.set_module('mtk_px_holder', 'hold')
declare
  c sys_refcursor; g number; n number;
begin
  open c for select /*+ parallel(b &DEG) full(b) mtk_pxt_holder */ grp, count(*) from mtk_px_big b group by grp order by grp;
  fetch c into g, n;
  dbms_session.sleep(&SECS);
  close c;
end;
/
exit
