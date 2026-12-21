@@_prologue.sql px_trace_queue
-- Statement queueing: parallel_degree_policy = auto (session) while another session holds more servers than
-- parallel_servers_target allows; the statement waits in the queue until they are released.
exec dbms_application_info.set_action('px_queue')
alter session set parallel_degree_policy = auto;
alter session set "_px_trace" = "low", "all";
select /*+ parallel(b 4) full(b) mtk_pxt_queue */ grp, count(*) from mtk_px_big b group by grp order by grp;
alter session set "_px_trace" = "none";
@@_epilogue.sql
