-- Demo "batch": one long session, a nightly job reading customers and orders in a PL/SQL loop.
-- Read-mostly on purpose (the lab is a Data Guard primary): an audit row every 50 iterations, deleted at the end.
-- About 520 bytes of trace per iteration at level 12 (19.27); run_gen.sh demo_batch runs 4.6 million for a 2.4 GB file.
-- Usage: @sc_demo_batch.sql <iterations>
define ITER=&1
@@_prologue.sql demo_batch
alter session set events '10046 trace name context forever, level 12';
exec dbms_application_info.set_action('nightly')
declare
  v_amt number;
  v_n   number;
  v_id  number;
begin
  for i in 1 .. &ITER loop
    v_id := mod(mod(i, 20000) * 7919, 20000) + 1;   -- mod first: i * 7919 overflows PLS_INTEGER
    select /* demo_batch_cust */ amount into v_amt from mtk_cust where id = v_id;
    if mod(i, 10) = 0 then
      for r in (select /* demo_batch_orders */ id, amount from mtk_orders where cust_id = v_id) loop
        v_n := r.amount;
      end loop;
    end if;
    if mod(i, 50) = 0 then
      insert into mtk_audit (id, table_name, row_id, cust_total) values (mtk_seq.nextval, 'DEMO', i, v_amt);
    end if;
    if mod(i, 1000) = 0 then
      commit;
    end if;
    if mod(i, 250000) = 0 then
      dbms_application_info.set_action('nightly ' || i);
      dbms_session.sleep(2);
    end if;
  end loop;
  commit;
end;
/
exec dbms_application_info.set_action('summary')
select /* demo_batch_summary */ count(*), sum(cust_total) from mtk_audit where table_name = 'DEMO';
exec dbms_application_info.set_action('cleanup')
delete from mtk_audit where table_name = 'DEMO';
commit;
@@_epilogue.sql
