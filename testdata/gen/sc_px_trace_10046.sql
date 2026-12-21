@@_prologue.sql px_trace_10046
-- Events 10046 (level 12) and "_px_trace" on in one session: two parallel statements and a serial one between them.
exec dbms_application_info.set_action('px_10046')
alter session set events '10046 trace name context forever, level 12';
alter session set "_px_trace" = "low", "all";
select /*+ parallel(b 4) full(b) mtk_pxt_mix */ count(*), max(pad) from mtk_px_big b;
select count(*) from dual;
select /*+ parallel(b 2) full(b) mtk_pxt_mix2 */ grp, count(*) from mtk_px_big b where amount > 9990 group by grp;
alter session set "_px_trace" = "none";
@@_epilogue.sql
