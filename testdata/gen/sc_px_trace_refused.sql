@@_prologue.sql px_trace_refused
-- The same shortage with parallel_min_percent = 80 (session): the statement fails with ORA-12827 instead.
exec dbms_application_info.set_action('px_refused')
alter session set parallel_min_percent = 80;
alter session set "_px_trace" = "low", "all";
select /*+ parallel(b 16) full(b) mtk_pxt_refused */ grp, count(*) from mtk_px_big b group by grp order by grp;
alter session set "_px_trace" = "none";
@@_epilogue.sql
