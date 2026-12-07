-- demo_pool request "report": an aggregate over every order (CPU, consistent gets)
select /* demo_report_daily */ trunc(o.order_date, 'MM') month, count(*) orders, sum(o.amount) amount
  from mtk_orders o join mtk_cust c on c.id = o.cust_id
 where c.amount > :cid / 100
 group by trunc(o.order_date, 'MM') order by 1;
