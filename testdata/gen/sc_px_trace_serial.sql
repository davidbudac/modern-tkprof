@@_prologue.sql px_trace_serial
-- 4 requested while all 40 PX servers are held: none is left, the statement runs serially.
exec dbms_application_info.set_action('px_serial')
alter session set "_px_trace" = "low", "all";
select /*+ parallel(b 4) full(b) mtk_pxt_serial */ grp, count(*) from mtk_px_big b group by grp order by grp;
alter session set "_px_trace" = "none";
@@_epilogue.sql
