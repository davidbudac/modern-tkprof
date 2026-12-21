@@_prologue.sql px_trace_trees
-- One statement with two parallelizers (two DFO trees): a parallel scalar subquery in the select list of a parallel query.
exec dbms_application_info.set_action('px_trees')
alter session set "_px_trace" = "low", "all";
select /*+ parallel(b 4) full(b) mtk_pxt_trees */ grp, count(*),
       (select /*+ parallel(o 2) full(o) no_unnest */ max(o.amount) from mtk_orders o) m
  from mtk_px_big b where amount > 9900 group by grp order by grp;
alter session set "_px_trace" = "none";
@@_epilogue.sql
