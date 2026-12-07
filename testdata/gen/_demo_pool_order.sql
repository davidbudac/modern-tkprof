-- demo_pool request "order": an insert, then the shared row every order updates (held for 0.3 s), then commit.
-- Concurrent orders queue on that row: enq: TX - row lock contention, spread over many files.
insert into mtk_orders (id, cust_id, order_date, amount, status)
  values (mtk_seq.nextval, :cid, sysdate, 42, 'DEMO') returning id into :oid;
update /* demo_order_hot */ mtk_cust set amount = amount where id = 1;
exec dbms_session.sleep(0.3)
commit;
