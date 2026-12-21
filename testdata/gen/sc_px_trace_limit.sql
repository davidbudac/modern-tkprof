@@_prologue.sql px_trace_limit
-- Auto DOP with parallel_degree_limit = 2 (session): the optimizer computes the degree, nothing is downgraded.
exec dbms_application_info.set_action('px_limit')
alter session set parallel_degree_policy = limited;
alter session set parallel_degree_limit = 2;
alter session set "_px_trace" = "low", "all";
select /*+ parallel full(b) mtk_pxt_limit */ grp, count(*) from mtk_px_big b group by grp order by grp;
alter session set "_px_trace" = "none";
@@_epilogue.sql
