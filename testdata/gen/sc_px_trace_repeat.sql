@@_prologue.sql px_trace_repeat
-- One cursor executed three times from PL/SQL (two binds), and once more abandoned after its first row.
exec dbms_application_info.set_action('px_repeat')
alter session set "_px_trace" = "low", "all";
declare
  n number;
  c sys_refcursor;
begin
  for i in 1 .. 3 loop
    select /*+ parallel(o 2) full(o) mtk_pxt_repeat */ count(*) into n from mtk_orders o where amount > i;
  end loop;
  open c for select /*+ parallel(o 2) full(o) mtk_pxt_abandon */ id from mtk_orders o;
  fetch c into n;
  close c;
end;
/
alter session set "_px_trace" = "none";
@@_epilogue.sql
