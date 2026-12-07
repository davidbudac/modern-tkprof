-- demo_pool request "browse": a customer page, three queries with binds and client round trips
set arraysize 15
select /* demo_browse_cust */ id, name, amount from mtk_cust where id = :cid;
select /* demo_browse_orders */ id, order_date, amount, status from mtk_orders where cust_id = :cid order by order_date desc;
select /* demo_browse_recent */ * from (select id, amount from mtk_orders where cust_id = :cid order by id desc) where rownum <= 5;
