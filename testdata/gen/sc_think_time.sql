-- One user at a client: four actions (screens), each a few statements with short pauses (< 1 s) between them,
-- separated by 2 to 4 s of think time at the client (host sleep: the session waits in SQL*Net message from client).
-- For user-experience segmentation (DESIGN § User experiences): at the default 1 s threshold the session splits into
-- four experiences; the short pauses stay inside them.
@@_prologue.sql think_time
variable cid number
alter session set events '10046 trace name context forever, level 12';
exec dbms_application_info.set_action('search')
exec :cid := 42
select /* think_search */ id, name, amount from mtk_cust where id between :cid and :cid + 20 order by id;
host sleep 0.3
select /* think_search_orders */ count(*), sum(amount) from mtk_orders where cust_id between :cid and :cid + 20;
host sleep 3
exec dbms_application_info.set_action('open')
select /* think_open_cust */ id, name, amount, notes from mtk_cust where id = :cid;
host sleep 0.2
select /* think_open_orders */ id, order_date, amount, status from mtk_orders where cust_id = :cid order by order_date desc;
host sleep 2
exec dbms_application_info.set_action('report')
select /* think_report */ trunc(o.order_date, 'MM') month, count(*), sum(o.amount)
  from mtk_orders o join mtk_cust c on c.id = o.cust_id
 where c.amount > 100 group by trunc(o.order_date, 'MM') order by 1;
host sleep 4
exec dbms_application_info.set_action('save')
insert into mtk_orders (id, cust_id, order_date, amount, status) values (mtk_seq.nextval, :cid, sysdate, 7, 'THINK');
host sleep 0.5
update /* think_save */ mtk_cust set amount = amount where id = :cid;
commit;
exec dbms_application_info.set_action('cleanup')
delete from mtk_orders where status = 'THINK';
commit;
@@_epilogue.sql
