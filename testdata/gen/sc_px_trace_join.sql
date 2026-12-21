@@_prologue.sql px_trace_join
-- Parallel execution trace, "_px_trace" = low, all: a hash join of two scans at DOP 4 (two slave sets), nothing downgraded.
exec dbms_application_info.set_action('px_join')
alter session set "_px_trace" = "low", "all";
select /*+ parallel(b 4) parallel(c 4) full(b) full(c) mtk_pxt_join */ c.id, count(*), sum(b.amount)
  from mtk_px_big b join mtk_cust c on c.id = b.grp + 1 group by c.id order by c.id;
alter session set "_px_trace" = "none";
@@_epilogue.sql
