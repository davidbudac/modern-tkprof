@@_prologue.sql px_trace_downgrade
-- 16 requested while another session holds 32 of the 40 PX servers: 8 are left, split into two sets, so DOP 4.
exec dbms_application_info.set_action('px_downgrade')
alter session set "_px_trace" = "low", "all";
select /*+ parallel(b 16) full(b) mtk_pxt_downgrade */ grp, count(*) from mtk_px_big b group by grp order by grp;
alter session set "_px_trace" = "none";
@@_epilogue.sql
